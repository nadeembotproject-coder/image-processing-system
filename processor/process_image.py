import io, os, sys, json, requests, subprocess
from PIL import Image, ImageEnhance, ImageFilter, ImageOps
import cv2
import numpy as np
import pytesseract

API = os.environ["IMAGE_API_URL"].rstrip("/")
SECRET = os.environ["RUNNER_CALLBACK_SECRET"]
JOB = json.loads(os.environ["GITHUB_EVENT_PATH"] and open(os.environ["GITHUB_EVENT_PATH"]).read())["client_payload"]
JOB_ID = JOB["jobId"]
HEADERS = {"Authorization": f"Bearer {SECRET}"}

def fetch(path):
    r = requests.get(f"{API}/internal/jobs/{JOB_ID}/{path}", headers=HEADERS, timeout=120)
    r.raise_for_status()
    return r.content

def inpaint(image, mask):
    arr = np.array(image.convert("RGB"))
    m = np.array(mask.convert("L").resize(image.size))
    # Prefer red brush strokes on the marked copy; otherwise accept a black/white mask.
    overlay = np.array(mask.convert("RGB").resize(image.size))
    hsv = cv2.cvtColor(overlay, cv2.COLOR_RGB2HSV)
    red1 = cv2.inRange(hsv, np.array([0, 90, 70]), np.array([12, 255, 255]))
    red2 = cv2.inRange(hsv, np.array([168, 90, 70]), np.array([180, 255, 255]))
    red = cv2.bitwise_or(red1, red2)
    if cv2.countNonZero(red) > 0:
        binary = red
    else:
        _, binary = cv2.threshold(m, 245, 255, cv2.THRESH_BINARY)
    result = cv2.inpaint(cv2.cvtColor(arr, cv2.COLOR_RGB2BGR), binary, 5, cv2.INPAINT_TELEA)
    return Image.fromarray(cv2.cvtColor(result, cv2.COLOR_BGR2RGB))

def run():
    source = Image.open(io.BytesIO(fetch("input"))).convert("RGB")
    op = JOB["operation"]
    opts = JOB.get("options", {})
    if op == "resize":
        w = max(1, min(4096, int(opts.get("width", 1024))))
        h = max(1, min(4096, int(opts.get("height", 1024))))
        source.thumbnail((w,h), Image.Resampling.LANCZOS)
    elif op == "compress":
        pass
    elif op == "convert":
        pass
    elif op == "crop":
        w,h = source.size
        left = max(0,min(w-1,int(opts.get("left",0))))
        top = max(0,min(h-1,int(opts.get("top",0))))
        right = max(left+1,min(w,int(opts.get("right",w))))
        bottom = max(top+1,min(h,int(opts.get("bottom",h))))
        source = source.crop((left,top,right,bottom))
    elif op == "rotate":
        source = source.rotate(int(opts.get("degrees",90)) % 360, expand=True)
    elif op == "grayscale":
        source = ImageOps.grayscale(source).convert("RGB")
    elif op == "sharpen":
        source = ImageEnhance.Sharpness(source).enhance(float(opts.get("factor",1.8)))
    elif op == "enhance":
        source = ImageOps.autocontrast(source)
        source = ImageEnhance.Contrast(source).enhance(1.12)
        source = ImageEnhance.Sharpness(source).enhance(1.35)
    elif op == "remove_text":
        # OCR boxes become a conservative inpainting mask; verify result before use.
        data = pytesseract.image_to_data(source, output_type=pytesseract.Output.DICT, config="--psm 11 -l eng+ara")
        mask = Image.new("L", source.size, 0)
        import PIL.ImageDraw
        draw = PIL.ImageDraw.Draw(mask)
        for i, text in enumerate(data["text"]):
            if text.strip() and int(data["conf"][i]) >= 35:
                x,y,w,h = data["left"][i],data["top"][i],data["width"][i],data["height"][i]
                pad = max(2, int(min(w,h)*0.12))
                draw.rectangle((max(0,x-pad),max(0,y-pad),min(source.width,x+w+pad),min(source.height,y+h+pad)),fill=255)
        source = inpaint(source,mask)
    elif op == "remove_regions":
        mask_bytes = fetch("mask")
        mask = Image.open(io.BytesIO(mask_bytes)).convert("L")
        source = inpaint(source,mask)
    elif op == "remove_background":
        # rembg is an optional heavy dependency; fail explicitly rather than return a fake result.
        from rembg import remove
        raw = remove(source)
        source = raw.convert("RGBA")
    elif op == "analyze":
        # Analysis is returned as a short image report in the job logs; no image pixels are changed.
        print(pytesseract.image_to_string(source)[:3000])
    output = io.BytesIO()
    fmt = str(opts.get("format","WEBP")).upper()
    if fmt not in ("WEBP","JPEG","PNG"):
        fmt = "WEBP"
    if fmt == "JPEG" and source.mode not in ("RGB","L"):
        source = source.convert("RGB")
    source.save(output,format=fmt,quality=max(30,min(95,int(opts.get("quality",88)))),optimize=True)
    payload = output.getvalue()
    r = requests.post(f"{API}/internal/jobs/{JOB_ID}/result",headers={**HEADERS,"Content-Type":"application/octet-stream","X-Output-Format":fmt.lower()},data=payload,timeout=180)
    r.raise_for_status()
    print(f"Job {JOB_ID} completed ({len(payload)} bytes)")

if __name__ == "__main__":
    subprocess.run(["apt-get","update","-qq"],check=True)
    subprocess.run(["apt-get","install","-y","-qq","tesseract-ocr","tesseract-ocr-ara"],check=True)
    run()
