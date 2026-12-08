import io, os, json, requests
from PIL import Image, ImageEnhance, ImageOps, ImageDraw
import cv2
import numpy as np
import pytesseract

API = os.environ["IMAGE_API_URL"].rstrip("/")
SECRET = os.environ["RUNNER_CALLBACK_SECRET"]
JOB = json.loads(open(os.environ["GITHUB_EVENT_PATH"]).read())["client_payload"]
JOB_ID = JOB["jobId"]
HEADERS = {"Authorization": f"Bearer {SECRET}"}
_LAMA = None
_LAMA_TRIED = False


def fetch(path):
    r = requests.get(f"{API}/internal/jobs/{JOB_ID}/{path}", headers=HEADERS, timeout=120)
    r.raise_for_status()
    return r.content


def lama_model():
    global _LAMA, _LAMA_TRIED
    if not _LAMA_TRIED:
        _LAMA_TRIED = True
        try:
            from simple_lama_inpainting import SimpleLama
            _LAMA = SimpleLama()
            print("LaMa neural inpainting model loaded")
        except Exception as exc:
            print(f"LaMa unavailable; using OpenCV fallback: {type(exc).__name__}: {exc}")
    return _LAMA


def build_region_mask(marked_image, target_size, original_image):
    marked = marked_image.convert("RGB").resize(target_size, Image.Resampling.NEAREST)
    rgb = np.asarray(marked)
    hsv = cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV)
    red_a = cv2.inRange(hsv, np.array([0, 65, 55]), np.array([14, 255, 255]))
    red_b = cv2.inRange(hsv, np.array([166, 65, 55]), np.array([180, 255, 255]))
    red = cv2.bitwise_or(red_a, red_b)
    # Exclude red pixels that were already present in the original photograph.
    original = np.asarray(original_image.convert("RGB").resize(target_size, Image.Resampling.NEAREST))
    changed = (np.max(np.abs(rgb.astype(np.int16) - original.astype(np.int16)), axis=2) > 35).astype(np.uint8) * 255
    red = cv2.bitwise_and(red, changed)

    if cv2.countNonZero(red) > 0:
        mask = red
    else:
        gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
        _, bright = cv2.threshold(gray, 220, 255, cv2.THRESH_BINARY)
        _, dark = cv2.threshold(gray, 45, 255, cv2.THRESH_BINARY_INV)
        bright_ratio = cv2.countNonZero(bright) / bright.size
        dark_ratio = cv2.countNonZero(dark) / dark.size
        if 0.001 < bright_ratio < 0.65:
            mask = bright
        elif 0.001 < dark_ratio < 0.35:
            mask = dark
        else:
            raise ValueError("No clear red annotation or black/white mask found. Mark the areas to erase with a red brush.")

    h, w = mask.shape
    radius = max(2, min(15, round(min(h, w) / 700)))
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (radius * 2 + 1, radius * 2 + 1))
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel)
    mask = cv2.dilate(mask, kernel, iterations=1)
    if cv2.countNonZero(mask) == 0:
        raise ValueError("The removal mask is empty.")
    return Image.fromarray(mask, mode="L")


def restore_region(image, mask):
    original = image.convert("RGB")
    binary = np.array(mask.convert("L").resize(original.size, Image.Resampling.NEAREST))
    binary = np.where(binary > 0, 255, 0).astype(np.uint8)
    if cv2.countNonZero(binary) == 0:
        raise ValueError("Nothing was selected for removal.")

    model = lama_model()
    restored = None
    if model is not None:
        try:
            max_side = 2048
            scale = min(1.0, max_side / max(original.size))
            if scale < 1.0:
                size = (max(1, round(original.width * scale)), max(1, round(original.height * scale)))
                model_image = original.resize(size, Image.Resampling.LANCZOS)
                model_mask = Image.fromarray(binary).resize(size, Image.Resampling.NEAREST)
            else:
                model_image, model_mask = original, Image.fromarray(binary)
            restored = model(model_image, model_mask).convert("RGB")
            # LaMa pads dimensions to multiples of 8; crop padding instead of stretching it.
            if restored.size != model_image.size:
                restored = restored.crop((0, 0, model_image.width, model_image.height))
            if restored.size != original.size:
                restored = restored.resize(original.size, Image.Resampling.LANCZOS)
            print("Removal engine: LaMa")
        except Exception as exc:
            print(f"LaMa inference failed; using OpenCV fallback: {type(exc).__name__}: {exc}")

    if restored is None:
        arr = np.asarray(original)
        radius = max(3, min(9, round(min(original.size) / 500)))
        bgr = cv2.cvtColor(arr, cv2.COLOR_RGB2BGR)
        telea = cv2.inpaint(bgr, binary, radius, cv2.INPAINT_TELEA)
        ns = cv2.inpaint(bgr, binary, radius, cv2.INPAINT_NS)
        chosen = telea if cv2.countNonZero(binary) < binary.size * 0.08 else ns
        restored = Image.fromarray(cv2.cvtColor(chosen, cv2.COLOR_BGR2RGB))
        print("Removal engine: OpenCV fallback")

    alpha = cv2.GaussianBlur(binary, (0, 0), sigmaX=1.2).astype(np.float32) / 255.0
    a = alpha[..., None]
    blended = np.asarray(restored).astype(np.float32) * a + np.asarray(original).astype(np.float32) * (1.0 - a)
    return Image.fromarray(np.clip(blended, 0, 255).astype(np.uint8))


def detect_text_mask(image):
    scale = min(2.0, max(1.0, 1800 / max(image.size)))
    work = image.convert("RGB")
    if scale > 1:
        work = work.resize((round(work.width * scale), round(work.height * scale)), Image.Resampling.LANCZOS)
    gray = cv2.cvtColor(np.asarray(work), cv2.COLOR_RGB2GRAY)
    variants = [
        Image.fromarray(gray),
        Image.fromarray(cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)[1]),
        Image.fromarray(cv2.adaptiveThreshold(gray, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY, 31, 11))
    ]
    boxes = []
    for variant in variants:
        for psm in (6, 11):
            try:
                data = pytesseract.image_to_data(variant, output_type=pytesseract.Output.DICT, config=f"--oem 1 --psm {psm} -l eng+ara+pus+fas")
            except Exception as exc:
                print(f"OCR pass failed: {exc}")
                continue
            for i, word in enumerate(data.get("text", [])):
                try:
                    confidence = float(data["conf"][i])
                    if not word.strip() or confidence < 30:
                        continue
                    x, y = int(data["left"][i] / scale), int(data["top"][i] / scale)
                    w, h = max(1, int(data["width"][i] / scale)), max(1, int(data["height"][i] / scale))
                    px, py = max(3, int(w * 0.16)), max(3, int(h * 0.28))
                    boxes.append((max(0, x-px), max(0, y-py), min(image.width, x+w+px), min(image.height, y+h+py)))
                except (ValueError, KeyError, IndexError):
                    continue

    if not boxes:
        raise ValueError("No readable text was detected. For stickers, logos, handwriting, or difficult text, use the marked-image removal option.")
    mask = Image.new("L", image.size, 0)
    draw = ImageDraw.Draw(mask)
    for box in boxes:
        draw.rectangle(box, fill=255)
    arr = cv2.dilate(np.asarray(mask), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)), iterations=1)
    return Image.fromarray(arr, mode="L")


def run():
    source = Image.open(io.BytesIO(fetch("input")))
    source = ImageOps.exif_transpose(source)
    if source.width * source.height > 30_000_000:
        source.thumbnail((6000, 6000), Image.Resampling.LANCZOS)
    source = source.convert("RGB")
    op = JOB["operation"]
    opts = JOB.get("options", {})

    if op == "resize":
        w = max(1, min(4096, int(opts.get("width", 1024))))
        h = max(1, min(4096, int(opts.get("height", 1024))))
        source.thumbnail((w, h), Image.Resampling.LANCZOS)
    elif op == "crop":
        w, h = source.size
        left = max(0, min(w-1, int(opts.get("left", 0))))
        top = max(0, min(h-1, int(opts.get("top", 0))))
        right = max(left+1, min(w, int(opts.get("right", w))))
        bottom = max(top+1, min(h, int(opts.get("bottom", h))))
        source = source.crop((left, top, right, bottom))
    elif op == "rotate":
        source = source.rotate(int(opts.get("degrees", 90)) % 360, expand=True)
    elif op == "grayscale":
        source = ImageOps.grayscale(source).convert("RGB")
    elif op == "compress":
        quality = max(25, min(92, int(opts.get("quality", 72))))
        max_side = max(256, min(4096, int(opts.get("max_side", 2560))))
        if max(source.size) > max_side:
            source.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
    elif op == "convert":
        requested = str(opts.get("format", "jpeg")).lower().replace(".", "")
        opts["format"] = requested if requested in ("jpg", "jpeg", "png", "webp") else "jpeg"
    elif op == "sharpen":
        source = ImageEnhance.Sharpness(source).enhance(float(opts.get("factor", 1.8)))
    elif op == "enhance":
        source = ImageOps.autocontrast(source)
        source = ImageEnhance.Contrast(source).enhance(1.12)
        source = ImageEnhance.Sharpness(source).enhance(1.35)
    elif op == "remove_text":
        source = restore_region(source, detect_text_mask(source))
    elif op == "auto_clean":
        # Best-effort single-image cleanup: OCR-detectable text only.
        # Vision-language descriptions do not provide pixel masks, so do not guess sticker/logo regions.
        try:
            text_mask = detect_text_mask(source)
            source = restore_region(source, text_mask)
            print("Auto-clean: removed OCR-detected text regions")
        except ValueError as exc:
            raise RuntimeError(f"Auto-clean could not safely detect removable text; refusing to send the unchanged original image: {exc}") from exc
    elif op == "remove_regions":
        marked = Image.open(io.BytesIO(fetch("mask")))
        source = restore_region(source, build_region_mask(marked, source.size, source))
    elif op == "remove_background":
        from rembg import remove
        source = remove(source).convert("RGBA")
    elif op == "analyze":
        print(pytesseract.image_to_string(source, lang="eng+ara")[:3000])

    output = io.BytesIO()
    if op == "remove_background":
        fmt = "PNG"
    elif op == "convert":
        fmt = str(opts.get("format", "jpeg")).upper()
    else:
        fmt = "JPEG"
    if fmt == "JPG":
        fmt = "JPEG"
    if fmt not in ("WEBP", "JPEG", "PNG"):
        fmt = "JPEG"
    quality = max(25, min(95, int(opts.get("quality", 72 if op == "compress" else 88))))
    if fmt == "JPEG" and source.mode not in ("RGB", "L"):
        source = source.convert("RGB")
    source.save(output, format=fmt, quality=quality, optimize=True)
    payload = output.getvalue()
    if fmt == "JPEG" and len(payload) > 9 * 1024 * 1024:
        for q in (78, 68, 58, 48, 38):
            output = io.BytesIO()
            source.save(output, format="JPEG", quality=q, optimize=True)
            payload = output.getvalue()
            if len(payload) <= 9 * 1024 * 1024:
                break
        while len(payload) > 9 * 1024 * 1024 and max(source.size) > 1200:
            source.thumbnail((int(source.width * 0.85), int(source.height * 0.85)), Image.Resampling.LANCZOS)
            output = io.BytesIO()
            source.save(output, format="JPEG", quality=55, optimize=True)
            payload = output.getvalue()
    r = requests.post(f"{API}/internal/jobs/{JOB_ID}/result", headers={**HEADERS, "Content-Type": "application/octet-stream", "X-Output-Format": fmt.lower()}, data=payload, timeout=180)
    r.raise_for_status()
    print(f"Job {JOB_ID} completed ({len(payload)} bytes)")


if __name__ == "__main__":
    run()
