const MAX_INPUT = 15 * 1024 * 1024;
const ALLOWED = new Set(["resize","compress","convert","crop","rotate","grayscale","sharpen","remove_text","remove_regions","auto_clean","remove_background","enhance","analyze"]);
const json = (data,status=200) => Response.json(data,{status,headers:{"cache-control":"no-store"}});
async function secretOk(request,secret) {
  if (!secret) return false;
  const supplied=request.headers.get("authorization")?.replace(/^Bearer\s+/i,"") ?? "";
  const enc=new TextEncoder();
  const [a,b]=await Promise.all([crypto.subtle.digest("SHA-256",enc.encode(supplied)),crypto.subtle.digest("SHA-256",enc.encode(secret))]);
  return crypto.subtle.timingSafeEqual(a,b);
}
async function telegramFile(env,fileId) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN secret is not configured");
  const metaRes=await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`);
  const meta=await metaRes.json();
  if (!meta.ok || !meta.result?.file_path) throw new Error("Telegram could not retrieve this image");
  if ((meta.result.file_size??0)>MAX_INPUT) throw new Error("Image is larger than 15 MB");
  const fileRes=await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${meta.result.file_path}`);
  if (!fileRes.ok) throw new Error("Telegram image download failed");
  const bytes=new Uint8Array(await fileRes.arrayBuffer());
  if (bytes.byteLength>MAX_INPUT) throw new Error("Image is larger than 15 MB");
  return bytes;
}
async function sendMessage(env,chatId,text) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN secret is not configured");
  const r=await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({chat_id:chatId,text})});
  if (!r.ok) throw new Error("Telegram message delivery failed");
}
async function sendResult(env,chatId,bytes,id,format,mime) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN secret is not configured");
  const form=new FormData(); form.set("chat_id",chatId); form.set("caption",`✅ انځور چمتو شو | ${id.slice(0,8)}`);
  const asPhoto = (format === "jpeg" || format === "jpg" || format === "png") && bytes.byteLength <= 9 * 1024 * 1024;
  form.set(asPhoto ? "photo" : "document",new Blob([bytes],{type:mime}),`image-${id.slice(0,8)}.${format}`);
  const method = asPhoto ? "sendPhoto" : "sendDocument";
  const r=await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`,{method:"POST",body:form});
  const result=await r.json().catch(()=>({}));
  if (!r.ok || !result.ok) throw new Error(result.description || "Telegram could not send the processed image");
}
async function dispatch(env,job) {
  if (!env.GITHUB_DISPATCH_TOKEN || !env.GITHUB_OWNER || !env.GITHUB_REPO) throw new Error("GitHub dispatch configuration is missing");
  const r=await fetch(`https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/dispatches`,{
    method:"POST",headers:{authorization:`Bearer ${env.GITHUB_DISPATCH_TOKEN}`,accept:"application/vnd.github+json","content-type":"application/json","x-github-api-version":"2022-11-28","user-agent":"image-processing-system"},
    body:JSON.stringify({event_type:"image-job",client_payload:job})
  });
  if (!r.ok) throw new Error(`GitHub dispatch failed: ${r.status}`);
}
export default {
  async fetch(request,env) {
    const url=new URL(request.url);
    try {
      if (request.method==="GET" && url.pathname==="/health") return json({ok:true,service:"image-processing-system",accountScope:"image-processing-system"});
      if (url.pathname.startsWith("/api/") && !await secretOk(request,env.INTERNAL_API_KEY)) return json({error:"unauthorized"},401);
      if (request.method==="GET" && url.pathname==="/api/menu") return json({command:"/image",sections:[
        {title:"بنسټیز سمون",items:[["resize","اندازه بدلول"],["crop","انځور پرې کول"],["rotate","څرخ او اړول"],["compress","حجم کمول"],["convert","JPG / PNG / WEBP بدلول"],["sharpen","روښانه او تېزول"],["grayscale","تور او سپین"]]},
        {title:"هوښیار پاکول",items:[["remove_text","متن پاکول"],["remove_regions","د متن او ښکاره نښو اتومات پاکولو هڅه (ازمایښتي)"],["remove_background","شالید لرې کول"],["enhance","کیفیت لوړول"],["analyze","د عکس AI پېژندنه"]]}
      ]});
      if (request.method==="POST" && url.pathname==="/api/jobs") {
        const body=await request.json();
        if (!body.chatId || !body.telegramFileId || !body.operation || !ALLOWED.has(body.operation)) return json({error:"invalid_request"},400);
        // Backward compatibility: old clients may still request remove_regions without a mask.
        // In that case route to the safe single-image auto-clean pipeline instead of asking for a second photo.
        const operation = body.operation==="remove_regions" && !body.maskTelegramFileId ? "auto_clean" : body.operation;
        const input=await telegramFile(env,body.telegramFileId);
        const id=crypto.randomUUID(),inputKey=`jobs/${id}/input`;
        await env.IMAGES_BUCKET.put(inputKey,input,{httpMetadata:{contentType:"application/octet-stream"}});
        let maskKey=null;
        if (body.maskTelegramFileId) { const mask=await telegramFile(env,body.maskTelegramFileId);maskKey=`jobs/${id}/mask`;await env.IMAGES_BUCKET.put(maskKey,mask); }
        const options=body.options??{};
        await env.DB.prepare("INSERT INTO image_jobs (id,chat_id,operation,input_key,mask_key,options_json,status,created_at) VALUES (?,?,?,?,?,?,'queued',?)").bind(id,String(body.chatId),operation,inputKey,maskKey,JSON.stringify(options),Date.now()).run();
        await env.JOBS_QUEUE.send({jobId:id,inputKey,operation,options});
        return json({ok:true,jobId:id,status:"queued"},202);
      }
      if (request.method==="POST" && url.pathname==="/api/ai/analyze") {
        const body=await request.json();
        if (!body.chatId || !body.telegramFileId) return json({error:"invalid_request"},400);
        const bytes=await telegramFile(env,body.telegramFileId); let binary="";
        for (const byte of bytes) binary+=String.fromCharCode(byte);
        const result=await env.AI.run("@cf/moondream/moondream3.1-9B-A2B",{task:"query",image:`data:image/jpeg;base64,${btoa(binary)}`,question:"Describe this image briefly. Read visible text if possible, and identify obvious stickers, logos, or watermarks. Do not guess unreadable text.",reasoning:false,stream:false,max_tokens:500});
        const answer=(result.answer??"د عکس تحلیل بشپړ نه شو.").slice(0,3500);
        await sendMessage(env,String(body.chatId),`🧠 د عکس AI تحلیل:\n${answer}`);
        return json({ok:true,answer});
      }
      const match=url.pathname.match(/^\/internal\/jobs\/([a-f0-9-]+)\/(input|mask|result|failure)$/i);
      if (match) {
        if (!await secretOk(request,env.RUNNER_CALLBACK_SECRET)) return json({error:"unauthorized"},401);
        const [,id,action]=match;
        const row=await env.DB.prepare("SELECT * FROM image_jobs WHERE id=?").bind(id).first();
        if (!row) return json({error:"job_not_found"},404);
        if (action==="input" || action==="mask") {
          const key=action==="input"?row.input_key:row.mask_key;
          if (!key) return json({error:"mask_not_found"},404);
          const object=await env.IMAGES_BUCKET.get(key);
          if (!object) return json({error:"object_not_found"},404);
          return new Response(object.body,{headers:{"content-type":object.httpMetadata?.contentType??"application/octet-stream","cache-control":"no-store"}});
        }
        if (action==="failure") {
          if (request.method!=="POST") return json({error:"method_not_allowed"},405);
          await env.DB.prepare("UPDATE image_jobs SET status='failed',finished_at=? WHERE id=?").bind(Date.now(),id).run();
          try {
            await sendMessage(env,row.chat_id,"❌ د عکس پروسس ناکام شو. اصلي عکس مو نه دی بدل شوی. لږ وروسته بیا هڅه وکړئ یا بل عکس وازمویئ.");
          } catch (notifyError) {
            console.error(JSON.stringify({message:"failure notification failed",jobId:id,error:notifyError instanceof Error?notifyError.message:String(notifyError)}));
          }
          return json({ok:true,status:"failed"});
        }
        if (request.method!=="POST") return json({error:"method_not_allowed"},405);
        const bytes=new Uint8Array(await request.arrayBuffer());
        if (!bytes.length || bytes.byteLength>15*1024*1024) return json({error:"invalid_output_size"},413);
        const format=(request.headers.get("x-output-format")??"webp").toLowerCase();
        const formats={webp:"image/webp",jpeg:"image/jpeg",jpg:"image/jpeg",png:"image/png"};
        const mime=formats[format]; if (!mime) return json({error:"unsupported_output_format"},400);
        const extension=format==="jpg"?"jpeg":format;
        const outputKey=`jobs/${id}/result.${extension}`;
        await env.IMAGES_BUCKET.put(outputKey,bytes,{httpMetadata:{contentType:mime}});
        await env.DB.prepare("UPDATE image_jobs SET output_key=?,status='completed',finished_at=? WHERE id=?").bind(outputKey,Date.now(),id).run();
        try { await sendResult(env,row.chat_id,bytes,id,extension,mime); }
        catch(e) { await env.DB.prepare("UPDATE image_jobs SET status='delivery_failed' WHERE id=?").bind(id).run();return json({ok:false,error:e instanceof Error?e.message:"delivery_failed"},502); }
        return json({ok:true,status:"completed"});
      }
      return json({error:"not_found"},404);
    } catch(error) {
      console.error(JSON.stringify({message:"image api error",error:error instanceof Error?error.message:String(error)}));
      return json({error:error instanceof Error?error.message:"internal_error"},500);
    }
  },
  async queue(batch,env) {
    for (const message of batch.messages) {
      try { await dispatch(env,message.body);await env.DB.prepare("UPDATE image_jobs SET status='dispatched' WHERE id=?").bind(message.body.jobId).run();message.ack(); }
      catch(error) { console.error(JSON.stringify({message:"dispatch failed",jobId:message.body.jobId,error:error instanceof Error?error.message:String(error)}));message.retry(); }
    }
  }
};