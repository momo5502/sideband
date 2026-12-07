import { readFile } from "node:fs/promises";
/** Preserve native credentials/usage, but admit only this image's trusted schema. */
export async function resetOmpDatabase(path, schemaPath) {
    const expected = JSON.parse(await readFile(schemaPath, "utf8"));
    const schema = new Map(expected.map(row => [JSON.stringify([row.type, row.name]), new Set([row.sql, ...(row.alternateSql ?? [])])]));
    const { DatabaseSync } = await import("node:sqlite"), database = new DatabaseSync(path);
    try {
        database.exec("PRAGMA trusted_schema=OFF");
        const objects = database.prepare("SELECT type,name,sql FROM sqlite_master").all();
        if (objects.length < expected.length)
            throw new Error("Persisted OMP schema is missing trusted objects; restore credentials into this review pair before resuming.");
        if (objects.length > expected.length || objects.some(row => !schema.get(JSON.stringify([row.type, row.name]))?.has(row.sql)))
            throw new Error("Persisted OMP schema differs from this image's trusted schema; restore credentials into a fresh review pair.");
        const tables = objects.filter(row => row.type === "table"), reset = ["cache", "settings", "meta", "model_perf", "model_usage", "command_usage", "hint_usage", "notice_claims"];
        if (tables.some(({ name }) => !name.startsWith("auth_") && ![...reset, "schema_version", "usage_history", "sqlite_sequence", "clients", "client_usage"].includes(name)))
            throw new Error("Unexpected persisted OMP configuration table; update the review image's reset policy.");
        database.exec("BEGIN IMMEDIATE");
        try {
            for (const name of reset)
                if (tables.some(table => table.name === name))
                    database.exec(`DELETE FROM "${name}"`);
            database.exec("COMMIT");
        }
        catch (error) {
            try {
                database.exec("ROLLBACK");
            }
            catch { }
            throw error;
        }
    }
    finally {
        database.close();
    }
}
//# sourceMappingURL=docker-state.js.map