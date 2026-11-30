# LibreTranslate service

These build files belong to the translator service, separate from the Node POS app.
The image includes English/Spanish models and defaults to 120 requests per minute.
Render environment variables can override these defaults.

For the existing `squad51-libretranslate-test` service, use these Render settings
after committing and pushing this directory to `Phillip-development`:

| Setting | Value |
| --- | --- |
| Branch | `Phillip-development` |
| Root Directory | Empty |
| Dockerfile Path | `./deploy/libretranslate/Dockerfile` |
| Docker Build Context Directory | `./deploy/libretranslate` |
| Docker Command | Empty (use the image's default startup command) |
| Health Check Path | `/health` |
| Environment: `LT_REQ_LIMIT` | `120` |

Then manually deploy the latest commit. These settings preserve the existing
translator URL; keep that URL in the POS service's `LIBRETRANSLATE_URL` setting.
The translator's `/` page returns 404 because the web UI is disabled; `/languages`
lists its supported languages. Confirm a new uncached translation through the
test POS app after deployment.

The repository's root `render.yaml` currently configures only the POS service.
It does not create or manage this translator service. For production, use a
team-owned translator and a branch containing these build files.
