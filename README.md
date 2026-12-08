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

Removal now prefers the LaMa neural inpainting model on CPU for marked regions and OCR-detected text, with OpenCV inpainting as a fallback. The runner installs the neural engine only for cleanup jobs and caches its model between compatible runs.\n\nFor stickers, logos, hand-drawn lines, and watermarks, users should send the original image and a second copy with the exact areas painted red. The mask detector compares the marked copy with the original so existing red objects are not intentionally selected. OCR cleanup runs multiple preprocessing and text-detection passes (English and Arabic-script OCR); small, stylized, curved, or low-contrast text may still be missed. No tool can guarantee perfect reconstruction, especially when removed content covers faces, fine details, or complex backgrounds.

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
- Worker `image-processing-system` has been deployed to the dedicated Cloudflare account.
- Queue consumer is attached to `image-processing-jobs` with concurrency set to 4 and the DLQ configured.
- D1 schema `image_jobs` has been applied.
- Workers AI binding uses Moondream 3.1 for image analysis; image reconstruction runs on isolated GitHub runners.
- The Worker URL is `https://image-processing-system.image-processing-system.workers.dev`.
- Live requests remain locked until the secrets below are set and the existing Telegram router forwards only its `/image` flow to this Worker. Do not change the Telegram webhook or other commands.

