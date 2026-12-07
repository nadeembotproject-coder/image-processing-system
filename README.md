# Image Processing System

Cloudflare-first image backend for the Telegram `/image` command.

## Dedicated account boundary
All resources belong only to the Cloudflare account `image-processing-system`. Never deploy this project to the Primary account. The active Telegram router/webhook is a separate system and must not be replaced.

## Main components
- Cloudflare Worker API: validates jobs and coordinates Telegram, storage, and dispatch.
- R2 bucket `image-processing-system`: original, mask, and result objects.
- D1 `image-processing-db`: job records and status.
- Queue `image-processing-jobs` with DLQ `image-processing-jobs-dlq`: asynchronous dispatch.
- KV `IMAGE_PROCESSING_CONFIG`: feature flags and non-secret configuration.
- Workers AI binding: vision model integration can be added for image understanding and region suggestions; deprecated inpainting models are not used.
- GitHub Actions: public-repository Ubuntu runners, one isolated 4-vCPU / 16-GB RAM VM per image job. Up to four simultaneous jobs are the initial target, subject to GitHub account concurrency.

## Important user-facing operations
Resize, crop, rotate, convert JPG/PNG/WEBP, compress, grayscale, sharpen/enhance, OCR-based text removal, masked sticker/line/watermark removal, background removal (optional dependency), and image analysis.

For reliable sticker, logo, line, and watermark removal, users should provide a mask image marking the exact region. OCR text removal can work automatically but may damage nearby detail. No tool can guarantee perfect reconstruction of every image.

## Secrets — never commit them
Set these Worker secrets in the dedicated Cloudflare account:
- `TELEGRAM_BOT_TOKEN`
- `INTERNAL_API_KEY`
- `RUNNER_CALLBACK_SECRET`
- `GITHUB_DISPATCH_TOKEN`

Set GitHub repository variable:
- `IMAGE_API_URL` = deployed Worker URL

The GitHub token should be fine-grained and limited to this repository, with permission to create repository dispatch events. Do not paste tokens into chat or commit them to this public repository.

## Deployment status
The Worker code and queue bindings are prepared in source. Deployment and live Telegram integration require the four secrets above and an explicit call from the existing Telegram router for `/image`. Do not change its webhook or other commands as part of this repository.
