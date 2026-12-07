interface Env {
  DB: D1Database;
  JOBS_QUEUE: Queue;
  CONFIG: KVNamespace;
  IMAGES_BUCKET: R2Bucket;
  AI: Ai;
  TELEGRAM_BOT_TOKEN?: string;
  INTERNAL_API_KEY?: string;
  RUNNER_CALLBACK_SECRET?: string;
  GITHUB_DISPATCH_TOKEN?: string;
  GITHUB_OWNER?: string;
  GITHUB_REPO?: string;
}
type Operation = "resize" | "compress" | "convert" | "crop" | "rotate" | "grayscale" | "sharpen" | "remove_text" | "remove_regions" | "remove_background" | "enhance" | "analyze";
const MAX_INPUT = 15 * 1024 * 1024;
const allowed = new Set<Operation>(["resize","compress","convert","crop","rotate","grayscale","sharpen","remove_text","remove_regions","remove_background","enhance","analyze"]);
const json = (data: unknown, status = 200) => Response.json(data, {status,headers:{"cache-control":"no-store"}});
async function secretOk(request: Request, secret?: string): Promise<boolean> {
  if (!secret) return false;
  const supplied = request.headers.get("authorization")?.replace(/^Bearer\\s+/i, "") ?? "";
  const enc = new TextEncoder();
  const [a,b] = await Promise.all([crypto.subtle.digest("SHA-256",enc.encode(supplied)),crypto.subtle.digest("SHA-256",enc.encode(secret))]);
  return crypto.subtle.timingSafeEqual(a,b);
}
async function telegramFile(env: Env, fileId: string): Promise<Uint8Array> {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN secret is not configured");
  const metaRes = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`);
  const meta = await metaRes.json() as {ok:boolean;result?:{file_path?:string;file_size?:number}};
  if (!meta.ok || !meta.result?.file_path) throw new Error("Telegram could not retrieve this image");
  if ((meta.result.file_size ?? 0) > MAX_INPUT) throw new Error("Image is larger than 15 MB");
  const fileRes = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${meta.result.file_path}`);
  if (!fileRes.ok) throw new Error("Telegram image download failed");
  const bytes = new Uint8Array(await fileRes.arrayBuffer());
  if (bytes.byteLength > MAX_INPUT) throw new Error("Image is larger than 15 MB");
  return bytes;
}
async function sendMessage(env: Env, chatId: string, text: string) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN secret is not configured");
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,{
    method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({chat_id:chatId,text})
  });
  if (!response.ok) throw new Error("Telegram message delivery failed");
}
async function sendTelegramResult(env: Env, chatId: string, bytes: Uint8Array, jobId: string, extension: string, mime: string) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN secret is not configured");
  const form = new FormData();
  form.set("chat_id",chatId);
  form.set("caption",`✅ انځور چمتو شو | ${jobId.slice(0,8)}`);
  form.set("document",new Blob([bytes],{type:mime}),`image-${jobId.slice(0,8)}.${extension}`);
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendDocument`,{method:"POST",body:form});
  if (!response.ok) throw new Error("Telegram could not send the processed image");
}
async function dispatchJob(env: Env, message: {jobId:string;inputKey:string;operation:Operation;options:Record<string,unknown>}) {
  if (!env.GITHUB_DISPATCH_TOKEN || !env.GITHUB_OWNER || !env.GITHUB_REPO) throw new Error("GitHub dispatch configuration is missing");
  const response = await fetch(`https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/dispatches`,{
    method:"POST",
    headers:{authorization:`Bearer ${env.GITHUB_DISPATCH_TOKEN}`,accept:"application/vnd.github+json","content-type":"application/json","x-github-api-version":"2022-11-28","user-agent":"image-processing-system"},
    body:JSON.stringify({event_type:"image-job",client_payload:message})
  });
  if (!response.ok) throw new Error(`GitHub dispatch failed: ${response.status}`);
}
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (request.method==="GET" && url.pathname==="/health") return json({ok:true,service:"image-processing-system",accountScope:"image-processing-system"});
      if (url.pathname.startsWith("/api/") && !await secretOk(request,env.INTERNAL_API_KEY)) return json({error:"unauthorized"},401);
      if (request.method==="GET" && url.pathname==="/api/menu") return json({command:"/image",sections:[
        {title:"بنسټیز سمون",items:[["resize","اندازه بدلول"],["crop","انځور پرې کول"],["rotate","څرخ او اړول"],["compress","حجم کمول"],["convert","JPG / PNG / WEBP بدلول"],["sharpen","روښانه او تېزول"],["grayscale","تور او سپین"]]},
        {title:"هوښیار پاکول",items:[["remove_text","متن پاکول"],["remove_regions","سټیکر، کرښې او واټرمارک پاکول"],["remove_background","شالید لرې کول"],["enhance","کیفیت لوړول"],["analyze","د عکس AI پېژندنه"]]}
      ]});
      if (request.method==="POST" && url.pathname==="/api/jobs") {
        const body=await request.json() as {chatId?:string|number;telegramFileId?:string;operation?:Operation;options?:Record<string,unknown>;maskTelegramFileId?:string};
        if (!body.chatId || !body.telegramFileId || !body.operation || !allowed.has(body.operation)) return json({error:"invalid_request"},400);
        if (body.operation==="remove_regions" && !body.maskTelegramFileId) return json({error:"mask_required",message:"Send a mask image with the regions to remove marked in white."},400);
        const input=await telegramFile(env,body.telegramFileId);
        const id=crypto.randomUUID(),inputKey=`jobs/${id}/input`;
        await env.IMAGES_BUCKET.put(inputKey,input,{httpMetadata:{contentType:"application/octet-stream"}});
        let maskKey:string|null=null;
        if (body.maskTelegramFileId) { const mask=await telegramFile(env,body.maskTelegramFileId);maskKey=`jobs/${id}/mask`;await env.IMAGES_BUCKET.put(maskKey,mask); }
        const options=body.options??{};
        await env.DB.prepare("INSERT INTO image_jobs (id,chat_id,operation,input_key,mask_key,options_json,status,created_at) VALUES (?,?,?,?,?,?,'queued',?)")
          .bind(id,String(body.chatId),body.operation,inputKey,maskKey,JSON.stringify(options),Date.now()).run();
        await env.JOBS_QUEUE.send({jobId:id,inputKey,operation:body.operation,options});
        return json({ok:true,jobId:id,status:"queued"},202);
      }
      if (request.method==="POST" && url.pathname==="/api/ai/analyze") {
        const body=await request.json() as {chatId?:string|number;telegramFileId?:string};
        if (!body.chatId || !body.telegramFileId) return json({error:"invalid_request"},400);
        const bytes=await telegramFile(env,body.telegramFileId);
        let binary="";for (const byte of bytes) binary+=String.fromCharCode(byte);
        const imageData=`data:image/jpeg;base64,${btoa(binary)}`;
        const result=await env.AI.run("@cf/moondream/moondream3.1-9B-A2B",{
          task:"query",image:imageData,question:"Describe this image briefly. Read visible text if possible, and identify any obvious stickers, logos, or watermarks. Do not guess unreadable text.",reasoning:false,stream:false,max_tokens:500
        }) as {answer?:string};
        const answer=result.answer?.slice(0,3500) || "د عکس تحلیل بشپړ نه شو.";
        await sendMessage(env,String(body.chatId),`🧠 د عکس AI تحلیل:\\n${answer}`);
        return json({ok:true,answer});
      }
      const match=url.pathname.match(/^\\/internal\\/jobs\\/([a-f0-9-]+)\\/(input|mask|result)$/i);
      if (match) {
        if (!await secretOk(request,env.RUNNER_CALLBACK_SECRET)) return json({error:"unauthorized"},401);
        const [,id,action]=match;
        const row=await env.DB.prepare("SELECT * FROM image_jobs WHERE id=?").bind(id).first<{id:string;chat_id:string;input_key:string;mask_key:string|null}>();
        if (!row) return json({error:"job_not_found"},404);
        if (action==="input" || action==="mask") {
          const key=action==="input"?row.input_key:row.mask_key;
          if (!key) return json({error:"mask_not_found"},404);
          const object=await env.IMAGES_BUCKET.get(key);
          if (!object) return json({error:"object_not_found"},404);
          return new Response(object.body,{headers:{"content-type":object.httpMetadata?.contentType??"application/octet-stream","cache-control":"no-store"}});
        }
        if (request.method!=="POST") return json({error:"method_not_allowed"},405);
        const bytes=new Uint8Array(await request.arrayBuffer());
        if (!bytes.length || bytes.byteLength>15*1024*1024) return json({error:"invalid_output_size"},413);
        const outputKey=`jobs/${id}/result.webp`;
        await env.IMAGES_BUCKET.put(outputKey,bytes,{httpMetadata:{contentType:"image/webp"}});
        await env.DB.prepare("UPDATE image_jobs SET output_key=?,status='completed',finished_at=? WHERE id=?").bind(outputKey,Date.now(),id).run();
        try { await sendTelegramResult(env,row.chat_id,bytes,id,extension,mime); }
        catch(e) { await env.DB.prepare("UPDATE image_jobs SET status='delivery_failed' WHERE id=?").bind(id).run();return json({ok:false,error:e instanceof Error?e.message:"delivery_failed"},502); }
        return json({ok:true,status:"completed"});
      }
      return json({error:"not_found"},404);
    } catch(error) {
      console.error(JSON.stringify({message:"image api error",error:error instanceof Error?error.message:String(error)}));
      return json({error:error instanceof Error?error.message:"internal_error"},500);
    }
  },
  async queue(batch:MessageBatch<{jobId:string;inputKey:string;operation:Operation;options:Record<string,unknown>}>,env:Env):Promise<void> {
    for (const message of batch.messages) {
      try { await dispatchJob(env,message.body);await env.DB.prepare("UPDATE image_jobs SET status='dispatched' WHERE id=?").bind(message.body.jobId).run();message.ack(); }
      catch(error) { console.error(JSON.stringify({message:"dispatch failed",jobId:message.body.jobId,error:error instanceof Error?error.message:String(error)}));message.retry(); }
    }
  }
} satisfies ExportedHandler<Env>;
