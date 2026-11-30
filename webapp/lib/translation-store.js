function createTranslationStore(db) {
    return {
        async read(texts) {
            if (!texts.length) return [];
            return db.query(`SELECT source_text, translated_text FROM translation_cache
                WHERE source_language = 'en' AND target_language = 'es' AND source_text = ANY($1::text[])`, [texts]);
        },
        async write(entries) {
            if (!entries.length) return;
            await db.query(`INSERT INTO translation_cache (source_text, translated_text)
                SELECT * FROM unnest($1::text[], $2::text[])
                ON CONFLICT (source_language, target_language, source_text) DO NOTHING`,
            [entries.map(([source]) => source), entries.map(([, value]) => value)]);
        }
    };
}

module.exports = { createTranslationStore };
