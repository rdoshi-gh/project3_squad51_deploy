-- Successful MyMemory translations are reusable until the English source changes.
-- Additive migration: safe to run again; existing translations are preserved.
CREATE TABLE IF NOT EXISTS translation_cache (
    source_language TEXT NOT NULL DEFAULT 'en' CHECK (source_language = 'en'),
    target_language TEXT NOT NULL DEFAULT 'es' CHECK (target_language = 'es'),
    source_text TEXT NOT NULL CHECK (octet_length(source_text) BETWEEN 1 AND 500),
    translated_text TEXT NOT NULL CHECK (length(btrim(translated_text)) BETWEEN 1 AND 4000),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (source_language, target_language, source_text)
);
