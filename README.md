# Image Processing System

Cloudflare-first image processing backend for the Telegram bot ecosystem.

## Account boundary
All Cloudflare resources for this project belong to the dedicated Cloudflare account signed in as `nadeemraffah@gmail.com`. Do not deploy or create resources in the Primary Cloudflare account.

## Architecture
- **Worker API**: accepts authenticated job requests, validates metadata, and coordinates work.
- **R2**: stores original, intermediate, and result image objects. Enable R2 on the dedicated account before provisioning the bucket.
- **Queues**: `image-processing-jobs` for asynchronous work and `image-processing-jobs-dlq` for exhausted failures.
- **D1**: `image-processing-db` stores job state and metadata.
- **KV**: `IMAGE_PROCESSING_CONFIG` stores non-secret configuration and feature flags.
- **GitHub Actions**: on-demand compute runner for CPU/memory-intensive image operations; it is not a permanently running server.

## Initial supported scope
Plan and implement validation, metadata inspection, resize, format conversion (JPEG/PNG/WebP/AVIF where libraries/runtime support it), compression, thumbnails, and safe output delivery. AI/OCR/background removal are optional later modules and must not be required for basic conversions.

## Reliability and security
- Queue messages contain job IDs and object keys, not image binaries.
- Enforce input byte, pixel, dimension, and allowed-format limits.
- Use idempotent job IDs, bounded retries, DLQ handling, leases/heartbeats, and stale-job reconciliation.
- Keep credentials in Cloudflare secrets / GitHub secrets or OIDC; never commit tokens.
- Use short-lived signed download URLs and clean temporary objects by lifecycle policy.
- Do not expose this Worker publicly until authentication and R2 bindings are configured.

## Current provisioning
- D1, main Queue, DLQ, and KV have been created in the dedicated Cloudflare account.
- R2 is not yet enabled on that account. Enable R2 in its Cloudflare Dashboard, then create the project bucket.
- Worker deployment and bindings are the next stage.
