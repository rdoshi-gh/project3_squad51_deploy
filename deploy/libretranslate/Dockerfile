# Official LibreTranslate 1.10.0. Keep the tested image pinned for repeatable builds.
FROM libretranslate/libretranslate@sha256:6cf78d417741c979a12ba4f9731284b1e66066dc090c8c810174a442e0926ba2

# Include English/Spanish models in the image so cold starts need no downloads.
RUN ./venv/bin/python scripts/install_models.py --load_only_lang_codes en,es

ENV LT_HOST=0.0.0.0 \
    LT_PORT=10000 \
    LT_LOAD_ONLY=en,es \
    LT_THREADS=1 \
    LT_DISABLE_WEB_UI=true \
    LT_DISABLE_FILES_TRANSLATION=true \
    LT_CHAR_LIMIT=4000 \
    LT_BATCH_LIMIT=32 \
    LT_REQ_LIMIT=120 \
    ARGOS_CHUNK_TYPE=MINISBD \
    OMP_NUM_THREADS=1

EXPOSE 10000
