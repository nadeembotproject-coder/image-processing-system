# Connect the existing Telegram router to /image

This repository must not replace the Telegram bot webhook. Keep the existing bot router as the only Telegram webhook receiver.

## Worker endpoint
`https://image-processing-system.image-processing-system.workers.dev`

## API authentication
Send `Authorization: Bearer <INTERNAL_API_KEY>` from the existing Telegram router.

## Menu
1. Call `GET /api/menu` and render the returned sections as inline keyboard buttons.
2. When the user selects an operation and sends a photo, call `POST /api/jobs` with JSON:
```json
{
  "chatId": 123456,
  "telegramFileId": "telegram-file-id",
  "operation": "resize",
  "options": { "width": 1200, "height": 1200 }
}
```
3. For AI analysis, call `POST /api/ai/analyze` with `chatId` and `telegramFileId`.
4. For text/sticker/line/watermark removal, OCR text removal can run automatically. For a specific sticker, line, logo or watermark, ask the user to send a duplicate image with red brush strokes over the exact areas to remove, then pass that second Telegram file ID as `maskTelegramFileId` with operation `remove_regions`.
5. Keep every other bot command and webhook handler unchanged.

## Required secrets
Set these only in the dedicated Cloudflare Worker:
- `TELEGRAM_BOT_TOKEN`
- `INTERNAL_API_KEY`
- `RUNNER_CALLBACK_SECRET`
- `GITHUB_DISPATCH_TOKEN`

Set GitHub repository Actions secret `RUNNER_CALLBACK_SECRET` to the same callback value, and repository variable `IMAGE_API_URL` to the Worker URL. Do not paste any token into chat or commit one to this public repository.

## Important limitations
- The current masked-region removal uses OpenCV inpainting, not generative AI. It can leave visible artifacts in complex backgrounds.
- OCR removal may miss decorative text, handwriting, and some scripts; the Arabic and English OCR packs are installed.
- Background removal uses CPU rembg and may take longer.
- Four separate public Ubuntu runners are the target. Each standard runner is a separate VM with 4 vCPU and 16 GB RAM; actual concurrency depends on GitHub's account limits.
