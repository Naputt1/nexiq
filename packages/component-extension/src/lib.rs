#[macro_use]
extern crate napi_derive;

use napi::bindgen_prelude::*;
use rusqlite::{params, Connection, OpenFlags};
use rust_core::*;
use std::collections::{HashMap, HashSet};
use std::path::Path;

// Dictionary for row-payload deflate (entities/relations data_json).
// MUST match ROW_PAYLOAD_DICTIONARY in @nexiq/shared db/sqlite.ts.
const ROW_PAYLOAD_DICTIONARY: &[u8] = b"{\"usageId\":\"\",\"ownerId\":\"\",\"ownerKind\":\"component\",\"accessPath\":[],\"isOptional\":false,\"isComputed\":false,\"displayLabel\":\"\"}{\"name\":\"\",\"hash\":\"\",\"dependencies\":{},\"loc\":{\"line\":0,\"column\":0},\"parentId\":\"\",\"scopeId\":\"\",\"isStatic\":false,\"memberKind\":\"\",\"declarationKind\":\"const\",\"type\":\"function\",\"kind\":\"variable\",\"file\":\"\",\"id\":\"\",\"var\":{},\"children\":{},\"render\":null,\"__childrenIds\":[],\"__renderId\":null}{\"type\":\"identifier\",\"refType\":\"named\",\"symbol_id\":\"\",\"entity_id\":\"\",\"instanceId\":\"\",\"srcId\":\"\",\"tag\":\"\",\"kind\":\"normal\",\"data\":null,\"value\":null}";

fn decode_row_payload(bytes: &[u8]) -> String {
    if bytes.first() == Some(&1) {
        // flate2's Decompress has no preset-dictionary API, so prime the
        // window with a leading stored block holding the dictionary:
        // BFINAL=0, BTYPE=00 (one header byte), LEN/NLEN, then the bytes.
        let mut primed: Vec<u8> = Vec::with_capacity(bytes.len() + ROW_PAYLOAD_DICTIONARY.len() + 5);
        primed.push(0);
        let len = ROW_PAYLOAD_DICTIONARY.len() as u16;
        primed.extend_from_slice(&len.to_le_bytes());
        primed.extend_from_slice(&(!len).to_le_bytes());
        primed.extend_from_slice(ROW_PAYLOAD_DICTIONARY);
        primed.extend_from_slice(&bytes[1..]);
        let mut out: Vec<u8> = Vec::new();
        {
            use std::io::Read;
            let mut decoder = flate2::read::DeflateDecoder::new(&primed[..]);
            if decoder.read_to_end(&mut out).is_err() {
                return String::from_utf8_lossy(bytes).into_owned();
            }
        }
        // Strip the primed dictionary bytes from the front of the output.
        let skip = ROW_PAYLOAD_DICTIONARY.len().min(out.len());
        let decoded = String::from_utf8_lossy(&out[skip..]).into_owned();
        return decoded;
    }
    String::from_utf8_lossy(bytes).into_owned()
}

#[napi(object)]
pub struct TaskContext {
    pub project_root: String,
    pub view_type: String,
    pub cache_db_path: Option<String>,
    pub source_db_path: Option<String>,
    pub sqlite_buffer: Option<Buffer>,
    pub lazy: Option<bool>,
    pub expanded_ids: Option<Vec<String>>,
    pub analysis_paths: Option<Vec<String>>,
}

fn serialize_connection(conn: &Connection) -> Result<Buffer> {
    conn.execute_batch("COMMIT").ok();
    conn.execute_batch("ROLLBACK").ok();
    let mut size: i64 = 0;
    unsafe {
        let db = conn.handle();
        let ptr =
            rusqlite::ffi::sqlite3_serialize(db, b"main\0".as_ptr() as *const i8, &mut size, 0u32);
        if ptr.is_null() {
            return Err(Error::from_reason("sqlite3_serialize failed"));
        }
        let result_vec = std::slice::from_raw_parts(ptr, size as usize).to_vec();
        rusqlite::ffi::sqlite3_free(ptr as *mut std::ffi::c_void);
        Ok(Buffer::from(result_vec))
    }
}

fn insert_lazy_scope_combos(
    conn: &Connection,
    source_alias: &str,
    prefix: &str,
    parent: &str,
) -> Result<()> {
    let sql = format!(
        "INSERT OR REPLACE INTO out_combos (id, name, type, parent_id, color, radius, collapsed, display_name, git_status, meta_json)
         SELECT ?1 || s.id, s.id, 'scope', NULLIF(?2, ''), NULL, 18, 1, s.id, NULL, NULL
         FROM {alias}.scopes s
         WHERE s.kind != 'module'
           AND NOT EXISTS (
             SELECT 1 FROM {alias}.scopes p WHERE p.id = s.parent_id AND p.kind != 'module'
           )",
        alias = source_alias
    );
    conn.execute(&sql, params![prefix, parent])
        .map_err(|e| Error::from_reason(format!("Failed to insert scope combos: {}", e)))?;
    Ok(())
}

fn insert_lazy_skeleton(
    conn: &Connection,
    context: &TaskContext,
    expanded_ids: &HashSet<String>,
) -> Result<()> {
    let mut ins_combo = conn
        .prepare(
            "INSERT OR REPLACE INTO out_combos (id, name, type, parent_id, color, radius, collapsed, display_name, git_status, meta_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        )
        .map_err(|e| Error::from_reason(format!("Failed to prepare combo insert: {}", e)))?;

    let selected_packages = |rows: &[(String, String, String)]| -> Vec<(String, String, String)> {
        match &context.analysis_paths {
            Some(paths) if !paths.is_empty() => rows
                .iter()
                .filter(|(_, path, _)| paths.contains(path))
                .cloned()
                .collect(),
            _ => rows.to_vec(),
        }
    };

    let package_expansions: Vec<&String> = expanded_ids
        .iter()
        .filter(|id| id.starts_with("package:"))
        .collect();
    let source_has_workspace = conn
        .prepare("SELECT 1 FROM source.workspace_packages")
        .is_ok();
    let mut workspace_alias = if source_has_workspace {
        Some("source".to_string())
    } else {
        None
    };

    if workspace_alias.is_none() {
        let manifest_path = Path::new(&context.project_root)
            .join(".nexiq")
            .join("workspace.sqlite");
        if manifest_path.exists()
            && conn
                .execute(
                    "ATTACH DATABASE ?1 AS workspace_manifest",
                    params![manifest_path.to_string_lossy().to_string()],
                )
                .is_ok()
            && conn
                .prepare("SELECT 1 FROM workspace_manifest.workspace_packages")
                .is_ok()
        {
            workspace_alias = Some("workspace_manifest".to_string());
        }
    }

    if let Some(alias) = workspace_alias {
        let mut stmt = conn
            .prepare(&format!(
                "SELECT package_id, path, db_path FROM {}.workspace_packages",
                alias
            ))
            .map_err(|e| {
                Error::from_reason(format!("Failed to query workspace packages: {}", e))
            })?;
        let rows: Vec<(String, String, String)> = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .map_err(|e| Error::from_reason(format!("Failed to read workspace packages: {}", e)))?
            .filter_map(|row| row.ok())
            .collect();
        let selected = selected_packages(&rows);

        if package_expansions.is_empty() {
            for (package_id, _, _) in &selected {
                ins_combo
                    .execute(params![
                        format!("package:{}", package_id),
                        package_id,
                        "package",
                        Option::<String>::None,
                        Option::<String>::None,
                        24,
                        1,
                        package_id,
                        Option::<String>::None,
                        Option::<String>::None
                    ])
                    .map_err(|e| {
                        Error::from_reason(format!("Failed to insert package combo: {}", e))
                    })?;
            }
            return Ok(());
        }

        for (index, (package_id, _, db_path)) in selected.iter().enumerate() {
            let combo_id = format!("package:{}", package_id);
            if !expanded_ids.contains(&combo_id) {
                continue;
            }
            let absolute_db_path = if Path::new(db_path).is_absolute() {
                db_path.clone()
            } else {
                Path::new(&context.project_root)
                    .join(db_path)
                    .to_string_lossy()
                    .to_string()
            };
            let alias = format!("lazy_pkg_{}", index);
            if conn
                .execute(
                    &format!("ATTACH DATABASE ?1 AS {}", alias),
                    params![absolute_db_path],
                )
                .is_err()
            {
                continue;
            }
            let prefix = format!("workspace:{}:", package_id);
            insert_lazy_scope_combos(conn, &alias, &prefix, &combo_id)?;
            conn.execute(&format!("DETACH DATABASE {}", alias), []).ok();
        }
        return Ok(());
    }

    let package_rows: Vec<(String, String, String)> = conn
        .prepare("SELECT id, '', '' FROM source.packages")
        .map_err(|e| Error::from_reason(format!("Failed to query packages: {}", e)))?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .map_err(|e| Error::from_reason(format!("Failed to read packages: {}", e)))?
        .filter_map(|row| row.ok())
        .collect();
    let package_id = package_rows.first().map(|row| row.0.clone());

    if package_expansions.is_empty() {
        insert_lazy_scope_combos(conn, "source", "", "")?;
        return Ok(());
    }

    if let Some(package_id) = package_id {
        let combo_id = format!("package:{}", package_id);
        if expanded_ids.contains(&combo_id) {
            insert_lazy_scope_combos(conn, "source", "", &combo_id)?;
        }
    }

    Ok(())
}

fn create_scope_views(conn: &Connection, expanded_ids: &HashSet<String>) -> Result<()> {
    let mut normalized_ids = expanded_ids.clone();
    for id in expanded_ids {
        if let Some((_, scope_id)) = id
            .strip_prefix("workspace:")
            .and_then(|rest| rest.split_once(':'))
        {
            normalized_ids.insert(scope_id.to_string());
        }
    }
    let scope_ids: Vec<&String> = normalized_ids
        .iter()
        .filter(|id| !id.starts_with("package:") && !id.starts_with("entrypoint:"))
        .collect();
    if scope_ids.is_empty() {
        return Ok(());
    }

    conn.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS nexiq_target_scope_ids (id TEXT PRIMARY KEY);
         DELETE FROM nexiq_target_scope_ids;",
    )
    .map_err(|e| Error::from_reason(format!("Failed to prepare target scopes: {}", e)))?;

    let mut insert = conn
        .prepare("INSERT OR IGNORE INTO nexiq_target_scope_ids (id) VALUES (?1)")
        .map_err(|e| Error::from_reason(format!("Failed to prepare scope insert: {}", e)))?;
    for id in scope_ids {
        insert
            .execute(params![id])
            .map_err(|e| Error::from_reason(format!("Failed to record target scope: {}", e)))?;
    }
    drop(insert);

    conn.execute_batch(
        "CREATE TEMP TABLE nexiq_target_scopes AS
         WITH RECURSIVE sub(id) AS (
           SELECT s.id FROM source.scopes s
           JOIN nexiq_target_scope_ids t ON t.id = s.id
           UNION
           SELECT s.id FROM source.scopes s
           JOIN sub ON s.parent_id = sub.id
         )
         SELECT id FROM sub;

         CREATE TEMP TABLE nexiq_target_entities AS
         SELECT e.id FROM source.entities e
         WHERE e.scope_id IN (SELECT id FROM nexiq_target_scopes);

         CREATE TEMP VIEW files AS SELECT * FROM source.files;
         CREATE TEMP VIEW packages AS SELECT * FROM source.packages;
         CREATE TEMP VIEW scopes AS SELECT * FROM source.scopes;
         CREATE TEMP VIEW exports AS SELECT * FROM source.exports;
         CREATE TEMP VIEW entities AS
           SELECT * FROM source.entities
           WHERE id IN (SELECT id FROM nexiq_target_entities);
         CREATE TEMP VIEW symbols AS
           SELECT * FROM source.symbols
           WHERE scope_id IN (SELECT id FROM nexiq_target_scopes);
         CREATE TEMP VIEW renders AS
           SELECT * FROM source.renders
           WHERE parent_entity_id IN (SELECT id FROM nexiq_target_entities);
         CREATE TEMP VIEW relations AS
           SELECT * FROM source.relations r
           WHERE r.from_id IN (SELECT id FROM nexiq_target_scopes)
              OR r.to_id IN (SELECT id FROM nexiq_target_scopes)
              OR r.from_id IN (SELECT id FROM nexiq_target_entities)
              OR r.to_id IN (SELECT id FROM nexiq_target_entities)
              OR r.from_id IN (SELECT id FROM symbols)
              OR r.to_id IN (SELECT id FROM symbols);",
    )
    .map_err(|e| Error::from_reason(format!("Failed to create scope views: {}", e)))?;

    Ok(())
}

fn external_scope_map(conn: &Connection) -> Result<HashMap<String, String>> {
    let mut map = HashMap::new();
    let mut stmt = conn
        .prepare(
            "SELECT id, scope_id FROM source.symbols
             UNION ALL SELECT id, scope_id FROM source.entities
             UNION ALL SELECT r.id, e.scope_id FROM source.renders r
             JOIN source.entities e ON e.id = r.parent_entity_id",
        )
        .map_err(|e| Error::from_reason(format!("Failed to prepare external scopes: {}", e)))?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| Error::from_reason(format!("Failed to read external scopes: {}", e)))?;
    for row in rows.flatten() {
        map.insert(row.0, row.1);
    }
    Ok(map)
}

fn try_lazy_skeleton(
    conn: &Connection,
    context: &TaskContext,
    tmp_path: &str,
) -> Result<Option<Buffer>> {
    if !context.lazy.unwrap_or(false) {
        return Ok(None);
    }

    let expanded: HashSet<String> = context
        .expanded_ids
        .clone()
        .unwrap_or_default()
        .into_iter()
        .collect();
    let has_scope_expansion = expanded
        .iter()
        .any(|id| !id.starts_with("package:") && !id.starts_with("entrypoint:"));
    if has_scope_expansion {
        return Ok(None);
    }

    rust_core::init_output_tables(conn)
        .map_err(|e| Error::from_reason(format!("Failed to create output tables: {}", e)))?;
    conn.execute_batch("BEGIN")
        .map_err(|e| Error::from_reason(format!("Failed to begin lazy transaction: {}", e)))?;
    insert_lazy_skeleton(conn, context, &expanded)?;
    let result = serialize_connection(conn)?;
    std::fs::remove_file(tmp_path).ok();
    Ok(Some(result))
}

#[napi]
pub fn run_component_task_sqlite(context: TaskContext) -> Result<Buffer> {
    // 1. Open a temporary file-based connection so ATTACH DATABASE works
    //    (SQLITE_OPEN_MEMORY prevents ATTACH, and we use sqlite3_serialize at the end).
    let tmp_path = format!("/tmp/nexiq-component-{}.sqlite", std::process::id());
    let conn = Connection::open_with_flags(
        &tmp_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
    )
    .map_err(|e| Error::from_reason(format!("Failed to open temp SQLite: {}", e)))?;
    conn.execute_batch(
        "PRAGMA synchronous = OFF; PRAGMA journal_mode = MEMORY; PRAGMA temp_store = MEMORY;",
    )
    .ok();

    if let Some(ref sqlite_buffer) = context.sqlite_buffer {
        // Fast path: deserialize the shared DB buffer from the JS orchestrator.
        // The shared DB already has source tables + out_* tables populated,
        // so we skip data aggregation and table creation entirely.
        unsafe {
            let db = conn.handle();
            let size = sqlite_buffer.len() as i64;
            let ptr = rusqlite::ffi::sqlite3_malloc64(size as u64);
            if ptr.is_null() {
                std::fs::remove_file(&tmp_path).ok();
                std::fs::remove_file(&tmp_path).ok();
                return Err(Error::from_reason(
                    "Failed to allocate memory for sqlite3_deserialize",
                ));
            }
            std::ptr::copy_nonoverlapping(sqlite_buffer.as_ptr(), ptr as *mut u8, size as usize);
            let rc = rusqlite::ffi::sqlite3_deserialize(
                db,
                b"main\0".as_ptr() as *const i8,
                ptr as *mut u8,
                size,
                size,
                1 | 2,
            );
            if rc != 0 {
                rusqlite::ffi::sqlite3_free(ptr as *mut std::ffi::c_void);
                std::fs::remove_file(&tmp_path).ok();
                return Err(Error::from_reason(format!(
                    "sqlite3_deserialize failed with code {}",
                    rc
                )));
            }
        }
    } else if let Some(source_db_path) = context.source_db_path.clone() {
        // Source mode: read the database in place through views instead of
        // copying every table into main or serializing a buffer.
        conn.execute("ATTACH DATABASE ?1 AS source", params![source_db_path])
            .map_err(|e| Error::from_reason(format!("Failed to attach source database: {}", e)))?;
        conn.execute_batch(
            "PRAGMA source.cache_size = -262144; PRAGMA source.mmap_size = 268435456;",
        )
        .ok();

        if let Some(result) = try_lazy_skeleton(&conn, &context, &tmp_path)? {
            drop(conn);
            std::fs::remove_file(&tmp_path).ok();
            return Ok(result);
        }

        rust_core::init_output_tables(&conn)
            .map_err(|e| Error::from_reason(format!("Failed to create output tables: {}", e)))?;
        if context.lazy.unwrap_or(false) {
            let expanded: HashSet<String> = context
                .expanded_ids
                .clone()
                .unwrap_or_default()
                .into_iter()
                .collect();
            create_scope_views(&conn, &expanded)?;
        } else {
            rust_core::create_source_views(&conn, "source")
                .map_err(|e| Error::from_reason(format!("Failed to create source views: {}", e)))?;
        }
    } else {
        let cache_db_path = context.cache_db_path.clone().ok_or_else(|| {
            Error::from_reason("cache_db_path is required for native Rust task execution")
        })?;

        // 3. Initialize data tables in main
        rust_core::init_data_tables(&conn)
            .map_err(|e| Error::from_reason(format!("Failed to create data tables: {}", e)))?;

        // 4. Aggregate data
        // 2. Attach the cache database read-only
        conn.execute("ATTACH DATABASE ?1 AS source", params![cache_db_path])
            .map_err(|e| Error::from_reason(format!("Failed to attach cache database: {}", e)))?;

        if let Some(result) = try_lazy_skeleton(&conn, &context, &tmp_path)? {
            drop(conn);
            std::fs::remove_file(&tmp_path).ok();
            return Ok(result);
        }

        let is_monorepo = conn
            .prepare("SELECT 1 FROM source.workspace_packages")
            .is_ok();

        if is_monorepo {
            let mut stmt = conn
                .prepare(
                    "SELECT package_id, path, db_path, name, version FROM source.workspace_packages",
                )
                .unwrap();
            let workspace_packages: Vec<(String, String, String, String, Option<String>)> = stmt
                .query_map([], |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                })
                .unwrap()
                .filter_map(|r| r.ok())
                .collect();

            for (i, (pkg_id, pkg_path, db_path, name, version)) in
                workspace_packages.iter().enumerate()
            {
                let offset = (i + 1) * 1000000;
                let prefix = format!("workspace:{}:", pkg_id);
                let pkg_rel = pkg_path.trim_start_matches('/').trim_end_matches('/');

                let abs_db_path = if Path::new(db_path).is_absolute() {
                    db_path.clone()
                } else {
                    Path::new(&context.project_root)
                        .join(db_path)
                        .to_str()
                        .unwrap()
                        .to_string()
                };

                if !Path::new(&abs_db_path).exists() {
                    continue;
                }

                let pkg_alias = format!("pkg_{}", i);
                conn.execute(
                    &format!("ATTACH DATABASE '{}' AS {}", abs_db_path, pkg_alias),
                    [],
                )
                .unwrap();

                let path_expr = if pkg_rel.is_empty() {
                    "path".to_string()
                } else {
                    format!(
                        "'/{}' || CASE WHEN path LIKE '/%' THEN path ELSE '/' || path END",
                        pkg_rel
                    )
                };

                // Id columns are id_map integers in schema v21+ caches;
                // reconstruct text ids (prefixed as before) when copying.
                // Older caches without id_map copy verbatim expressions.
                let has_id_map: bool = conn
                    .query_row(
                        &format!(
                            "SELECT COUNT(*) FROM {}.sqlite_master WHERE type = 'table' AND name = 'id_map'",
                            pkg_alias
                        ),
                        [],
                        |r| r.get::<_, i64>(0),
                    )
                    .map(|n| n > 0)
                    .unwrap_or(false);

                conn.execute_batch(&format!("
                    INSERT OR IGNORE INTO main.packages (id, name, version, path) VALUES ('{}', '{}', '{}', '{}');

                    INSERT OR IGNORE INTO main.files (id, path, package_id, hash, fingerprint, default_export, star_exports_json, entry_point)
                    SELECT id + {}, {}, '{}', hash, fingerprint, default_export, star_exports_json, entry_point FROM {}.files;
                ",
                    pkg_id, name, version.as_deref().unwrap_or("0.0.0"), pkg_path,
                    offset, path_expr, pkg_id, pkg_alias
                )).unwrap();

                let id_tables_batch = if has_id_map {
                    format!(
                        "INSERT OR IGNORE INTO main.scopes (id, file_id, parent_id, kind, entity_id, data_json) \
                         SELECT '{0}' || mi.txt, s.file_id + {2}, CASE WHEN s.parent_id IS NOT NULL THEN '{0}' || mp.txt ELSE NULL END, s.kind, CASE WHEN s.entity_id IS NOT NULL THEN '{0}' || me.txt ELSE NULL END, s.data_json \
                         FROM {1}.scopes s \
                         JOIN {1}.id_map mi ON mi.n = s.id \
                         LEFT JOIN {1}.id_map mp ON mp.n = s.parent_id \
                         LEFT JOIN {1}.id_map me ON me.n = s.entity_id; \
                         INSERT OR IGNORE INTO main.entities (id, scope_id, kind, name, type, line, column, end_line, end_column, declaration_kind, data_json) \
                         SELECT '{0}' || mi.txt, '{0}' || ms.txt, e.kind, e.name, e.type, e.line, e.column, e.end_line, e.end_column, e.declaration_kind, e.data_json \
                         FROM {1}.entities e \
                         JOIN {1}.id_map mi ON mi.n = e.id \
                         JOIN {1}.id_map ms ON ms.n = e.scope_id; \
                         INSERT OR IGNORE INTO main.symbols (id, entity_id, scope_id, name, path, is_alias, has_default, data_json) \
                         SELECT '{0}' || mi.txt, '{0}' || me.txt, '{0}' || ms.txt, s.name, s.path, s.is_alias, s.has_default, s.data_json \
                         FROM {1}.symbols s \
                         JOIN {1}.id_map mi ON mi.n = s.id \
                         JOIN {1}.id_map me ON me.n = s.entity_id \
                         JOIN {1}.id_map ms ON ms.n = s.scope_id; \
                         INSERT OR IGNORE INTO main.renders (id, file_id, parent_entity_id, parent_render_id, tag, symbol_id, line, column, kind, data_json) \
                         SELECT '{0}' || mi.txt, r.file_id + {2}, '{0}' || mp.txt, CASE WHEN r.parent_render_id IS NOT NULL THEN '{0}' || mpr.txt ELSE NULL END, r.tag, CASE WHEN r.symbol_id IS NOT NULL THEN '{0}' || msy.txt ELSE NULL END, r.line, r.column, r.kind, r.data_json \
                         FROM {1}.renders r \
                         JOIN {1}.id_map mi ON mi.n = r.id \
                         JOIN {1}.id_map mp ON mp.n = r.parent_entity_id \
                         LEFT JOIN {1}.id_map mpr ON mpr.n = r.parent_render_id \
                         LEFT JOIN {1}.id_map msy ON msy.n = r.symbol_id; \
                         INSERT OR IGNORE INTO main.exports (id, scope_id, symbol_id, entity_id, name, is_default) \
                         SELECT '{0}' || mi.txt, '{0}' || ms.txt, CASE WHEN ex.symbol_id IS NOT NULL THEN '{0}' || msy.txt ELSE NULL END, CASE WHEN ex.entity_id IS NOT NULL THEN '{0}' || me.txt ELSE NULL END, ex.name, ex.is_default \
                         FROM {1}.exports ex \
                         JOIN {1}.id_map mi ON mi.n = ex.id \
                         JOIN {1}.id_map ms ON ms.n = ex.scope_id \
                         LEFT JOIN {1}.id_map msy ON msy.n = ex.symbol_id \
                         LEFT JOIN {1}.id_map me ON me.n = ex.entity_id;",
                        prefix, pkg_alias, offset
                    )
                } else {
                    format!(
                        "INSERT OR IGNORE INTO main.scopes (id, file_id, parent_id, kind, entity_id, data_json) \
                         SELECT '{0}' || id, file_id + {2}, CASE WHEN parent_id IS NOT NULL THEN '{0}' || parent_id ELSE NULL END, kind, CASE WHEN entity_id IS NOT NULL THEN '{0}' || entity_id ELSE NULL END, data_json FROM {1}.scopes; \
                         INSERT OR IGNORE INTO main.entities (id, scope_id, kind, name, type, line, column, end_line, end_column, declaration_kind, data_json) \
                         SELECT '{0}' || id, '{0}' || scope_id, kind, name, type, line, column, end_line, end_column, declaration_kind, data_json FROM {1}.entities; \
                         INSERT OR IGNORE INTO main.symbols (id, entity_id, scope_id, name, path, is_alias, has_default, data_json) \
                         SELECT '{0}' || id, '{0}' || entity_id, '{0}' || scope_id, name, path, is_alias, has_default, data_json FROM {1}.symbols; \
                         INSERT OR IGNORE INTO main.renders (id, file_id, parent_entity_id, parent_render_id, tag, symbol_id, line, column, kind, data_json) \
                         SELECT '{0}' || id, file_id + {2}, '{0}' || parent_entity_id, CASE WHEN parent_render_id IS NOT NULL THEN '{0}' || parent_render_id ELSE NULL END, tag, CASE WHEN symbol_id IS NOT NULL THEN '{0}' || symbol_id ELSE NULL END, line, column, kind, data_json FROM {1}.renders; \
                         INSERT OR IGNORE INTO main.exports (id, scope_id, symbol_id, entity_id, name, is_default) \
                         SELECT '{0}' || id, '{0}' || scope_id, CASE WHEN symbol_id IS NOT NULL THEN '{0}' || symbol_id ELSE NULL END, CASE WHEN entity_id IS NOT NULL THEN '{0}' || entity_id ELSE NULL END, name, is_default FROM {1}.exports;",
                        prefix, pkg_alias, offset
                    )
                };
                conn.execute_batch(&id_tables_batch).unwrap();
                let relations_batch = if has_id_map {
                    format!(
                        "INSERT OR IGNORE INTO main.relations (from_id, to_id, kind, line, column, data_json) \
                         SELECT '{0}' || mf.txt, '{0}' || mt.txt, r.kind, r.line, r.column, r.data_json \
                         FROM {1}.relations r \
                         JOIN {1}.id_map mf ON mf.n = r.from_id \
                         JOIN {1}.id_map mt ON mt.n = r.to_id;",
                        prefix, pkg_alias
                    )
                } else {
                    format!(
                        "INSERT OR IGNORE INTO main.relations (from_id, to_id, kind, line, column, data_json) \
                         SELECT '{0}' || from_id, '{0}' || to_id, kind, line, column, data_json FROM {1}.relations;",
                        prefix, pkg_alias
                    )
                };
                conn.execute_batch(&relations_batch).unwrap();

                conn.execute(&format!("DETACH DATABASE {}", pkg_alias), [])
                    .unwrap();
            }
        } else {
            // Single project: Copy source tables into main so data survives serialization
            let mut stmt = conn
                .prepare("SELECT name FROM source.sqlite_master WHERE type IN ('table', 'view')")
                .map_err(|e| Error::from_reason(format!("Failed to query schema: {}", e)))?;
            let tables: Vec<String> = stmt
                .query_map([], |row| row.get(0))
                .unwrap()
                .filter_map(|r| r.ok())
                .collect();

            // Id columns are id_map integers in schema v21+ caches;
            // older caches copy every table verbatim.
            let source_has_id_map = conn
                .query_row(
                    "SELECT COUNT(*) FROM source.sqlite_master WHERE type = 'table' AND name = 'id_map'",
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .map(|n| n > 0)
                .unwrap_or(false);

            for table in tables {
                if !table.starts_with("sqlite_")
                    && !table.starts_with("out_")
                    && !(source_has_id_map
                        && matches!(
                            table.as_str(),
                            "relations" | "entities" | "scopes" | "symbols" | "renders" | "exports"
                        ))
                {
                    conn.execute_batch(&format!(
                        "DROP TABLE IF EXISTS main.\"{0}\"; CREATE TABLE main.\"{0}\" AS SELECT * FROM source.\"{0}\"",
                        table
                    )).map_err(|e| {
                        Error::from_reason(format!("Failed to copy table {}: {}", table, e))
                    })?;
                }
            }
            if source_has_id_map {
                conn.execute_batch(
                    "DROP TABLE IF EXISTS main.relations;
                     CREATE TABLE main.relations AS
                     SELECT r.file_id, mf.txt AS from_id, mt.txt AS to_id,
                            r.kind, r.line, r.column, r.data_json
                     FROM source.relations r
                     JOIN source.id_map mf ON mf.n = r.from_id
                     JOIN source.id_map mt ON mt.n = r.to_id;
                     DROP TABLE IF EXISTS main.entities;
                     CREATE TABLE main.entities AS
                     SELECT mi.txt AS id, ms.txt AS scope_id, e.kind, e.name, e.type,
                            e.line, e.column, e.end_line, e.end_column,
                            e.declaration_kind, e.data_json
                     FROM source.entities e
                     JOIN source.id_map mi ON mi.n = e.id
                     JOIN source.id_map ms ON ms.n = e.scope_id;
                     DROP TABLE IF EXISTS main.scopes;
                     CREATE TABLE main.scopes AS
                     SELECT mi.txt AS id, s.file_id, mp.txt AS parent_id,
                            mpr.txt AS parent_ref, s.kind, me.txt AS entity_id, s.data_json
                     FROM source.scopes s
                     JOIN source.id_map mi ON mi.n = s.id
                     LEFT JOIN source.id_map mp ON mp.n = s.parent_id
                     LEFT JOIN source.id_map mpr ON mpr.n = s.parent_ref
                     LEFT JOIN source.id_map me ON me.n = s.entity_id;
                     DROP TABLE IF EXISTS main.symbols;
                     CREATE TABLE main.symbols AS
                     SELECT mi.txt AS id, me.txt AS entity_id, ms.txt AS scope_id,
                            s.name, s.path, s.is_alias, s.has_default, s.data_json
                     FROM source.symbols s
                     JOIN source.id_map mi ON mi.n = s.id
                     JOIN source.id_map me ON me.n = s.entity_id
                     JOIN source.id_map ms ON ms.n = s.scope_id;
                     DROP TABLE IF EXISTS main.renders;
                     CREATE TABLE main.renders AS
                     SELECT mi.txt AS id, r.file_id, mp.txt AS parent_entity_id,
                            mpr.txt AS parent_render_id, r.render_index, r.tag,
                            msy.txt AS symbol_id, r.line, r.column, r.kind, r.data_json
                     FROM source.renders r
                     JOIN source.id_map mi ON mi.n = r.id
                     JOIN source.id_map mp ON mp.n = r.parent_entity_id
                     LEFT JOIN source.id_map mpr ON mpr.n = r.parent_render_id
                     LEFT JOIN source.id_map msy ON msy.n = r.symbol_id;
                     DROP TABLE IF EXISTS main.exports;
                     CREATE TABLE main.exports AS
                     SELECT mi.txt AS id, ms.txt AS scope_id, msy.txt AS symbol_id,
                            me.txt AS entity_id, ex.name, ex.is_default, ex.export_kind
                     FROM source.exports ex
                     JOIN source.id_map mi ON mi.n = ex.id
                     JOIN source.id_map ms ON ms.n = ex.scope_id
                     LEFT JOIN source.id_map msy ON msy.n = ex.symbol_id
                     LEFT JOIN source.id_map me ON me.n = ex.entity_id",
                ).map_err(|e| {
                    Error::from_reason(format!("Failed to copy id-interned tables: {}", e))
                })?;
            }
        }
    }

    // 5. Ensure output tables exist
    rust_core::init_output_tables(&conn)
        .map_err(|e| Error::from_reason(format!("Failed to create output tables: {}", e)))?;

    // 6. Run logic
    // Fetch necessary data
    let files: Vec<FileRow> = conn
        .prepare("SELECT id, path, package_id, entry_point FROM files")
        .unwrap()
        .query_map([], |row| {
            Ok(FileRow {
                id: row.get(0)?,
                path: row.get(1)?,
                package_id: row.get(2)?,
                entry_point: row.get(3)?,
            })
        })
        .unwrap()
        .filter_map(|r| r.ok())
        .collect();

    let entities: Vec<EntityRow> = conn
        .prepare("SELECT id, scope_id, kind, name, type, line, \"column\", data_json FROM entities")
        .unwrap()
        .query_map([], |row| {
            Ok(EntityRow {
                id: row.get(0)?,
                scope_id: row.get(1)?,
                kind: row.get(2)?,
                name: row.get(3)?,
                item_type: row.get(4)?,
                line: row.get(5)?,
                column: row.get(6)?,
                data_json: match row.get_ref(7)? {
                    rusqlite::types::ValueRef::Blob(b) => Some(decode_row_payload(b)),
                    rusqlite::types::ValueRef::Text(t) => {
                        Some(String::from_utf8_lossy(t).into_owned())
                    }
                    _ => None,
                },
            })
        })
        .unwrap()
        .filter_map(|r| r.ok())
        .collect();

    let symbols: Vec<SymbolRow> = conn
        .prepare("SELECT id, entity_id, scope_id, name, path, is_alias FROM symbols")
        .unwrap()
        .query_map([], |row| {
            Ok(SymbolRow {
                id: row.get(0)?,
                entity_id: row.get(1)?,
                scope_id: row.get(2)?,
                name: row.get(3)?,
                path: row.get(4)?,
                is_alias: row.get(5)?,
            })
        })
        .unwrap()
        .filter_map(|r| r.ok())
        .collect();

    let scopes: Vec<ScopeRow> = conn
        .prepare("SELECT id, file_id, parent_id, kind, entity_id, data_json FROM scopes")
        .unwrap()
        .query_map([], |row| {
            Ok(ScopeRow {
                id: row.get(0)?,
                file_id: row.get(1)?,
                parent_id: row.get(2)?,
                kind: row.get(3)?,
                entity_id: row.get(4)?,
                data_json: row.get(5)?,
            })
        })
        .unwrap()
        .filter_map(|r| r.ok())
        .collect();

    let scope_redirect: HashMap<String, String> = scopes
        .iter()
        .filter_map(|s| s.entity_id.as_ref().map(|eid| (eid.clone(), s.id.clone())))
        .collect();

    let relations: Vec<RelationRow> = conn
        .prepare("SELECT from_id, to_id, kind, data_json FROM relations")
        .unwrap()
        .query_map([], |row| {
            Ok(RelationRow {
                from_id: row.get(0)?,
                to_id: row.get(1)?,
                kind: row.get(2)?,
                data_json: match row.get_ref(3)? {
                    rusqlite::types::ValueRef::Blob(b) => Some(decode_row_payload(b)),
                    rusqlite::types::ValueRef::Text(t) => {
                        Some(String::from_utf8_lossy(t).into_owned())
                    }
                    _ => None,
                },
            })
        })
        .unwrap()
        .filter_map(|r| r.ok())
        .collect();

    let packages: Vec<PackageRow> = conn
        .prepare("SELECT id, name, version, path FROM packages")
        .unwrap()
        .query_map([], |row| {
            Ok(PackageRow {
                id: row.get(0)?,
                name: row.get(1)?,
                version: row.get(2)?,
                path: row.get(3)?,
            })
        })
        .unwrap()
        .filter_map(|r| r.ok())
        .collect();
    let renders: Vec<RenderRow> = conn
        .prepare("SELECT id, file_id, parent_entity_id, parent_render_id, symbol_id, tag, kind, line, \"column\", data_json FROM renders")
        .unwrap()
        .query_map([], |row| {
            Ok(RenderRow {
                id: row.get(0)?,
                file_id: row.get(1)?,
                parent_entity_id: row.get(2)?,
                parent_render_id: row.get(3)?,
                symbol_id: row.get(4)?,
                tag: row.get(5)?,
                kind: row.get(6)?,
                line: row.get(7)?,
                column: row.get(8)?,
                data_json: row.get(9)?,
            })
        })
        .unwrap()
        .filter_map(|r| r.ok())
        .collect();

    // --- Pre-processing: Redirection Map ---
    let mut redirection_map: HashMap<String, String> = HashMap::new();
    let mut export_map: HashMap<String, HashMap<String, String>> = HashMap::new(); // Map<file_path OR package_name, Map<export_name, symbol_id>>

    // Build export map
    if table_exists(&conn, "exports") {
        let mut exp_stmt = conn.prepare("SELECT e.name, s.id, f.path, p.name FROM exports e JOIN symbols s ON e.symbol_id = s.id JOIN scopes sc ON e.scope_id = sc.id JOIN files f ON sc.file_id = f.id LEFT JOIN packages p ON f.package_id = p.id").unwrap();
        let exports_iter = exp_stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            })
            .unwrap();
        for exp in exports_iter.filter_map(|r| r.ok()) {
            let (exp_name, sym_id, file_path, pkg_name) = exp;
            export_map
                .entry(file_path)
                .or_default()
                .insert(exp_name.clone(), sym_id.clone());
            if let Some(name) = pkg_name {
                export_map.entry(name).or_default().insert(exp_name, sym_id);
            }
        }
    }

    // Build redirection map for imports
    let package_path_map: HashMap<String, String> = packages
        .iter()
        .map(|p| (p.id.clone(), p.path.clone()))
        .collect();
    let file_info_map: HashMap<i32, FileInfo> = files
        .iter()
        .map(|f| {
            (
                f.id,
                FileInfo {
                    path: f.path.clone(),
                    package_id: f.package_id.clone(),
                    project_path: f
                        .package_id
                        .as_ref()
                        .and_then(|id| package_path_map.get(id).cloned()),
                    entry_point: f.entry_point.clone(),
                },
            )
        })
        .collect();

    // Build entity_id -> scope_combo_id mapping for render edges
    let entity_to_scope: HashMap<String, String> = scopes
        .iter()
        .filter_map(|s| s.entity_id.clone().map(|eid| (eid, s.id.clone())))
        .collect();

    // Direct id indexes for the hot joins below. The vectors stay the source of
    // truth; these maps only replace repeated linear `.iter().find()` scans.
    let entity_by_id: HashMap<&str, &EntityRow> =
        entities.iter().map(|e| (e.id.as_str(), e)).collect();
    let scope_by_id: HashMap<&str, &ScopeRow> = scopes.iter().map(|s| (s.id.as_str(), s)).collect();
    let scope_by_entity: HashMap<&str, &ScopeRow> =
        scopes.iter().fold(HashMap::new(), |mut map, scope| {
            if let Some(entity_id) = scope.entity_id.as_deref() {
                // Keep the first scope per entity, matching the old `.find()`.
                map.entry(entity_id).or_insert(scope);
            }
            map
        });
    let symbol_by_entity: HashMap<&str, &SymbolRow> =
        symbols.iter().fold(HashMap::new(), |mut map, symbol| {
            // Keep the first symbol per entity, matching the old `.find()`.
            map.entry(symbol.entity_id.as_str()).or_insert(symbol);
            map
        });
    let symbol_scope: HashMap<&str, &str> = symbols
        .iter()
        .map(|symbol| (symbol.id.as_str(), symbol.scope_id.as_str()))
        .collect();
    let render_scope: HashMap<&str, &str> = renders
        .iter()
        .filter_map(|render| {
            scope_by_entity
                .get(render.parent_entity_id.as_str())
                .map(|scope| (render.id.as_str(), scope.id.as_str()))
        })
        .collect();
    let mut scope_top_level: HashMap<String, String> = HashMap::new();
    for scope in &scopes {
        if scope.kind == "module" {
            continue;
        }
        let mut current = scope.id.as_str();
        loop {
            let Some(parent) = scope_by_id
                .get(current)
                .and_then(|s| s.parent_id.as_deref())
            else {
                break;
            };
            let Some(parent_scope) = scope_by_id.get(parent).copied() else {
                break;
            };
            if parent_scope.kind == "module" {
                break;
            }
            current = parent;
        }
        scope_top_level.insert(scope.id.clone(), current.to_string());
    }

    let lazy = context.lazy.unwrap_or(false);
    let mut expanded_ids: HashSet<String> = context
        .expanded_ids
        .clone()
        .unwrap_or_default()
        .into_iter()
        .collect();
    for id in expanded_ids.clone() {
        if let Some((_, scope_id)) = id
            .strip_prefix("workspace:")
            .and_then(|rest| rest.split_once(':'))
        {
            expanded_ids.insert(scope_id.to_string());
        }
        if let Some(top) = scope_top_level.get(&id) {
            expanded_ids.insert(top.clone());
        }
    }

    let external_scope = if lazy && context.source_db_path.is_some() {
        external_scope_map(&conn).unwrap_or_default()
    } else {
        HashMap::new()
    };

    for sym in &symbols {
        if let Some(entity) = entity_by_id.get(sym.entity_id.as_str()).copied() {
            if entity.kind == "import" {
                if let Some(dj) = &entity.data_json {
                    if let Ok(dj_json) = serde_json::from_str::<serde_json::Value>(dj) {
                        if let (Some(source), Some(imported_name)) =
                            (dj_json["source"].as_str(), dj_json["importedName"].as_str())
                        {
                            let source_path = source.to_string();
                            let mut target_sym_id = export_map
                                .get(&source_path)
                                .and_then(|m| m.get(imported_name));

                            // If not found and source is a package-relative path (starts with /), try to resolve it to root-relative
                            if target_sym_id.is_none() && source_path.starts_with('/') {
                                if let Some(file_info) = scope_by_id
                                    .get(sym.scope_id.as_str())
                                    .and_then(|scope| file_info_map.get(&scope.file_id))
                                {
                                    if let Some(pkg_path) = &file_info.project_path {
                                        let pkg_rel =
                                            pkg_path.trim_start_matches('/').trim_end_matches('/');
                                        if !pkg_rel.is_empty() {
                                            let resolved_path = format!(
                                                "/{}/{}",
                                                pkg_rel,
                                                source_path.trim_start_matches('/')
                                            );
                                            target_sym_id = export_map
                                                .get(&resolved_path)
                                                .and_then(|m| m.get(imported_name));
                                        }
                                    }
                                }
                            }

                            if let Some(sym_id) = target_sym_id {
                                redirection_map.insert(sym.id.clone(), sym_id.clone());
                            }
                        }
                    }
                }
            }
        }
    }

    // --- Pre-processing: Effect Scopes ---
    let mut effect_scopes: Vec<(String, i32, i32, i32, i32, i32)> = Vec::new();
    for entity in &entities {
        if lazy {
            let top = scope_top_level
                .get(&entity.scope_id)
                .map(String::as_str)
                .unwrap_or(entity.scope_id.as_str());
            if !expanded_ids.contains(top) && !expanded_ids.contains(entity.scope_id.as_str()) {
                continue;
            }
        }
        let prefix = if entity.id.starts_with("workspace:") {
            let parts: Vec<&str> = entity.id.split(':').collect();
            if parts.len() >= 3 {
                format!("{}:{}:", parts[0], parts[1])
            } else {
                "".to_string()
            }
        } else {
            "".to_string()
        };

        if let Some(dj) = &entity.data_json {
            if let Ok(dj_json) = serde_json::from_str::<serde_json::Value>(dj) {
                if let Some(effects) = dj_json["effects"].as_object() {
                    for (eff_id_raw, eff_val) in effects {
                        if let Some(scope) = eff_val["scope"].as_object() {
                            let start_line = scope["start"]["line"].as_i64().unwrap_or(0) as i32;
                            let start_col = scope["start"]["column"].as_i64().unwrap_or(0) as i32;
                            let end_line = scope["end"]["line"].as_i64().unwrap_or(0) as i32;
                            let end_col = scope["end"]["column"].as_i64().unwrap_or(0) as i32;

                            let eff_id = format!("{}{}", prefix, eff_id_raw);
                            let file_id = scope_by_id
                                .get(entity.scope_id.as_str())
                                .map(|scope| scope.file_id)
                                .unwrap_or(0);
                            effect_scopes
                                .push((eff_id, file_id, start_line, start_col, end_line, end_col));
                        }
                    }
                }
            }
        }
    }

    let use_package_combos = packages.len() > 1;
    let top_level_scope_id = |scope_id: &str| -> String {
        scope_top_level
            .get(scope_id)
            .cloned()
            .unwrap_or_else(|| scope_id.to_string())
    };
    let package_combo_for_scope = |scope_id: &str| -> Option<String> {
        scope_by_id
            .get(scope_id)
            .and_then(|scope| file_info_map.get(&scope.file_id))
            .and_then(|file| file.package_id.as_ref())
            .map(|package_id| format!("package:{}", package_id))
    };
    let is_scope_content_visible = |scope_id: &str| -> bool {
        if !lazy {
            return true;
        }
        let top = top_level_scope_id(scope_id);
        expanded_ids.contains(top.as_str()) || expanded_ids.contains(scope_id)
    };
    let is_scope_combo_visible = |scope_id: &str, is_top_level: bool| -> bool {
        if !lazy {
            return true;
        }
        let top = top_level_scope_id(scope_id);
        if expanded_ids.contains(top.as_str()) {
            return true;
        }
        if !is_top_level {
            return false;
        }
        if use_package_combos {
            return package_combo_for_scope(scope_id)
                .map(|package_combo| expanded_ids.contains(package_combo.as_str()))
                .unwrap_or(false);
        }
        false
    };
    let mut added_combos = HashSet::new();
    let mut added_nodes = HashSet::new();

    let mut edge_map: HashMap<String, (String, String, String, i32, Vec<serde_json::Value>)> =
        HashMap::new();

    let mut var_parent_map: HashMap<String, Option<String>> = HashMap::new();

    let add_edge_local = |source: &str,
                          target: &str,
                          kind: &str,
                          _name: &str,
                          data: Option<&str>,
                          redirection_map: &HashMap<String, String>,
                          scope_redirect: &HashMap<String, String>,
                          added_combos: &HashSet<String>,
                          var_parent_map: &HashMap<String, Option<String>>,
                          edge_map: &mut HashMap<
        String,
        (String, String, String, i32, Vec<serde_json::Value>),
    >| {
        let s0 = redirection_map
            .get(source)
            .cloned()
            .unwrap_or_else(|| source.to_string());
        let s = if added_combos.contains(&s0) {
            s0.clone()
        } else {
            scope_redirect.get(&s0).unwrap_or(&s0).clone()
        };
        let t0 = redirection_map
            .get(target)
            .cloned()
            .unwrap_or_else(|| target.to_string());
        let t = scope_redirect.get(&t0).unwrap_or(&t0).clone();

        let (s, t) = if s == t { (s0, t0) } else { (s, t) };

        // Skip edge if the source is already a child of the target combo.
        // Only skip for non-combo sources (e.g., variables) — render combos
        // that share an entity's ID should still get their arrow.
        if !added_combos.contains(&s) {
            if let Some(parent_id) = var_parent_map.get(&s).and_then(|p| p.as_ref()) {
                if parent_id == &t {
                    return;
                }
            }
        }

        let e_id = format!("{}-{}-{}", s, t, kind);
        let entry = edge_map
            .entry(e_id)
            .or_insert((s, t, kind.to_string(), 0, Vec::new()));
        entry.3 += 1;
        if let Some(d) = data {
            if let Ok(j) = serde_json::from_str::<serde_json::Value>(d) {
                entry.4.push(j);
            }
        }
    };

    let get_source_group_label = |entity: &EntityRow| -> String {
        let mut label = entity.name.clone().unwrap_or_else(|| entity.kind.clone());

        if let Some(dj) = &entity.data_json {
            if let Ok(dj_json) = serde_json::from_str::<serde_json::Value>(dj) {
                if entity.kind == "hook" {
                    if let Some(call_name) = dj_json["call"]["name"].as_str() {
                        return call_name.to_string();
                    }
                }

                if let Some(dependencies) = dj_json["dependencies"].as_object() {
                    for dependency in dependencies.values() {
                        if let Some(dep_name) = dependency["name"].as_str() {
                            label = dep_name.to_string();
                            break;
                        }
                    }
                }
            }
        }

        label
    };

    // Helper to insert results
    let mut ins_node = conn.prepare("INSERT OR REPLACE INTO out_nodes (id, name, type, combo_id, color, radius, display_name, git_status, meta_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)").unwrap();
    let mut ins_combo = conn.prepare("INSERT OR REPLACE INTO out_combos (id, name, type, parent_id, color, radius, collapsed, display_name, git_status, meta_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)").unwrap();
    let mut ins_edge = conn.prepare("INSERT OR REPLACE INTO out_edges (id, source, target, name, kind, category, meta_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)").unwrap();
    let mut ins_detail = conn.prepare("INSERT OR REPLACE INTO out_details (id, file_name, project_path, line, \"column\", data_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6)").unwrap();

    // Emit entry point combos and track them for render reparenting
    let mut entry_combo_by_file: HashMap<i32, (String, Option<String>)> = HashMap::new();
    for (file_id, file_info) in &file_info_map {
        if let Some(ep) = &file_info.entry_point {
            let ep_id = format!("entrypoint:{}", file_info.path.replace('/', "_"));
            let root_component = if let Ok(ep_val) = serde_json::from_str::<serde_json::Value>(ep) {
                ep_val["component"].as_str().map(|s| s.to_string())
            } else {
                None
            };

            // Entry point combo
            ins_combo
                .execute(params![
                    ep_id,
                    "entry",
                    "entry",
                    None::<String>,
                    None::<String>,
                    18.0,
                    0,
                    "entry",
                    None::<String>,
                    Some(ep.clone()),
                ])
                .unwrap();

            entry_combo_by_file.insert(*file_id, (ep_id, root_component));
        }
    }

    // 0. Pre-create Package Combos if multiple packages exist
    if use_package_combos {
        for pkg in &packages {
            let pkg_cid = format!("package:{}", pkg.id);
            ins_combo
                .execute(params![
                    pkg_cid,
                    pkg.id.clone(),
                    "package",
                    None::<String>,
                    None::<String>,
                    24.0,
                    1,
                    pkg.id.clone(),
                    None::<String>,
                    None::<String>
                ])
                .unwrap();
            added_combos.insert(pkg_cid);
        }
    }

    // 1. Scopes -> Combos
    for scope in &scopes {
        if scope.kind == "module" {
            continue;
        }
        let is_top_level = scope_top_level
            .get(&scope.id)
            .map(|top| top == &scope.id)
            .unwrap_or(true);
        if !is_scope_combo_visible(&scope.id, is_top_level) {
            continue;
        }
        let mut parent_id = scope.parent_id.clone().and_then(|pid| {
            scope_by_id
                .get(pid.as_str())
                .filter(|parent| parent.kind != "module")
                .map(|_| pid)
        });
        if parent_id.is_none() && use_package_combos {
            if let Some(fi) = file_info_map.get(&scope.file_id) {
                if let Some(pkg_id) = &fi.package_id {
                    let pkg_cid = format!("package:{}", pkg_id);
                    if added_combos.contains(&pkg_cid) {
                        parent_id = Some(pkg_cid);
                    }
                }
            }
        }
        ins_combo
            .execute(params![
                scope.id,
                scope.id.clone(),
                "scope",
                parent_id,
                None::<String>,
                18.0,
                1,
                scope.id.clone(),
                None::<String>,
                None::<String>
            ])
            .unwrap();
        added_combos.insert(scope.id.clone());
    }

    // 2. Symbols -> Nodes/Combos
    let mut state_value_map: HashMap<String, String> = HashMap::new();

    // Pre-scan: identify hook entities that have destructured children (path-bearing symbols).
    // These entities will be wrapped in a source-group combo by the path-grouping logic below,
    // making a standalone node for the entity's own symbol redundant.
    let mut hook_entities_with_paths: HashSet<String> = HashSet::new();
    for symbol in &symbols {
        if let Some(path_str) = &symbol.path {
            if !path_str.is_empty()
                && path_str != "[]"
                && entity_by_id
                    .get(symbol.entity_id.as_str())
                    .is_some_and(|e| e.kind == "hook")
            {
                hook_entities_with_paths.insert(symbol.entity_id.clone());
            }
        }
    }

    for symbol in &symbols {
        if symbol.name.starts_with("jsx@") {
            continue;
        }
        let entity = match entity_by_id.get(symbol.entity_id.as_str()).copied() {
            Some(entity) if entity.kind != "import" => entity,
            _ => continue,
        };

        // Skip state entity-level names and setters — only show the state value (index 0)
        // Redirect edges from skipped state symbols to the value symbol
        if entity.kind == "state" {
            if let Some(path_str) = &symbol.path {
                if let Ok(path_json) = serde_json::from_str::<serde_json::Value>(path_str) {
                    if let Some(path_arr) = path_json.as_array() {
                        if !path_arr.is_empty() && path_arr[0] != "0" && path_arr[0] != 0 {
                            if let Some(value_sym_id) = state_value_map.get(&entity.id) {
                                redirection_map.insert(symbol.id.clone(), value_sym_id.clone());
                            }
                            continue;
                        }
                    }
                }
            } else {
                if let Some(value_sym_id) = state_value_map.get(&entity.id) {
                    redirection_map.insert(symbol.id.clone(), value_sym_id.clone());
                }
                continue;
            }
            // Record the value symbol for this state entity
            state_value_map.insert(entity.id.clone(), symbol.id.clone());
        }

        let scope = scope_by_id.get(symbol.scope_id.as_str()).copied();
        if lazy
            && !scope
                .map(|s| is_scope_content_visible(&s.id))
                .unwrap_or(false)
        {
            continue;
        }
        let file_info = scope.and_then(|s| file_info_map.get(&s.file_id));
        let block_scope = scope_by_entity.get(entity.id.as_str()).copied();

        let mut pc_id = if let Some(bs) = block_scope {
            // Update existing scope combo
            let combo_type = if entity.kind == "normal" {
                "variable"
            } else {
                &entity.kind
            };

            let is_memo = entity
                .data_json
                .as_ref()
                .and_then(|dj| serde_json::from_str::<serde_json::Value>(dj).ok())
                .and_then(|v| v.get("memo").and_then(|m| m.as_bool()))
                .unwrap_or(false)
                || entity.kind == "memo";

            let display_name = if is_memo {
                format!("{} (memo)", symbol.name)
            } else {
                symbol.name.clone()
            };

            conn.execute(
                "UPDATE out_combos SET name = ?1, display_name = ?2, type = ?3 WHERE id = ?4",
                params![symbol.name, display_name, combo_type, bs.id],
            )
            .unwrap();
            Some(bs.id.clone())
        } else {
            let mut pid = scope
                .filter(|s| s.kind != "module")
                .map(|_| symbol.scope_id.clone());
            if pid.is_none() && use_package_combos {
                if let Some(fi) = file_info.as_ref() {
                    if let Some(pkg_id) = &fi.package_id {
                        let pkg_cid = format!("package:{}", pkg_id);
                        if added_combos.contains(&pkg_cid) {
                            pid = Some(pkg_cid);
                        }
                    }
                }
            }
            pid
        };

        // Only group 'normal' variables into effects.
        // Also check that it's NOT a function variable (likely has its own scope)
        if entity.kind == "normal" && entity.item_type.as_deref() == Some("data") {
            let symbol_file_id = scope.map(|s| s.file_id).unwrap_or(0);
            if let Some(effect) = effect_scopes
                .iter()
                .find(|(_, eff_file_id, sl, sc, el, ec)| {
                    if *eff_file_id != symbol_file_id {
                        return false;
                    }
                    let line = entity.line.unwrap_or(0);
                    let col = entity.column.unwrap_or(0);

                    // Refine: Check if the variable'S DECLARATION scope is within the effect scope.
                    if let Some(s) = scope {
                        if let Some(dj) = &s.data_json {
                            if let Ok(s_json) = serde_json::from_str::<serde_json::Value>(dj) {
                                if let (Some(start), Some(end)) =
                                    (s_json["start"].as_object(), s_json["end"].as_object())
                                {
                                    let s_line = start["line"].as_i64().unwrap_or(0) as i32;
                                    let e_line = end["line"].as_i64().unwrap_or(0) as i32;

                                    // Variable's scope must be inside effect's scope
                                    if s_line >= *sl && e_line <= *el {
                                        return true;
                                    }
                                }
                            }
                        }
                    }

                    if line > *sl && line < *el {
                        return true;
                    }
                    if line == *sl && line == *el {
                        return col >= *sc && col <= *ec;
                    }
                    if line == *sl {
                        return col >= *sc;
                    }
                    if line == *el {
                        return col <= *ec;
                    }

                    false
                })
            {
                pc_id = Some(effect.0.clone());
            }
        }

        if entity.kind == "prop" {
            // Find the parent component combo ID.
            // A prop's scope_id is the component's scope ID.
            let pid = symbol.scope_id.clone();
            let props_cid = format!("{}-props", pid);
            if !added_combos.contains(&props_cid) {
                conn.execute(
                    "INSERT INTO out_combos (id, name, type, parent_id, color, radius, collapsed, display_name, git_status, meta_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                    params![props_cid, "props", "prop", pid.clone(), None::<String>, 12.0, 1, "props", None::<String>, None::<String>],
                ).unwrap();
                added_combos.insert(props_cid.clone());
            }
            pc_id = Some(props_cid);
        }

        var_parent_map.insert(symbol.id.clone(), pc_id.clone());

        // Path-based grouping (Destructuring)
        if let Some(path_str) = &symbol.path {
            if let Ok(path_json) = serde_json::from_str::<serde_json::Value>(path_str) {
                if let Some(path_arr) = path_json.as_array() {
                    let should_create_source_group = entity.kind == "hook"
                        && !path_arr.is_empty()
                        && (symbol.is_alias || path_arr.len() > 1);

                    if should_create_source_group {
                        let sc_id = format!("{}:source:{}", symbol.scope_id, entity.id);
                        if !added_combos.contains(&sc_id) {
                            let source_label = get_source_group_label(entity);
                            ins_combo
                                .execute(params![
                                    sc_id,
                                    source_label,
                                    "source-group",
                                    pc_id,
                                    None::<String>,
                                    16.0,
                                    1,
                                    source_label,
                                    None::<String>,
                                    None::<String>
                                ])
                                .unwrap();
                            ins_detail
                                .execute(params![
                                    sc_id,
                                    file_info.map(|f| f.path.clone()),
                                    file_info.and_then(|f| f.project_path.clone()),
                                    entity.line.unwrap_or(0),
                                    entity.column.unwrap_or(0),
                                    entity.data_json
                                ])
                                .unwrap();
                            added_combos.insert(sc_id.clone());
                        }
                        pc_id = Some(sc_id);
                    }

                    let mut current_parent = pc_id.clone();
                    let mut path_prefix = if should_create_source_group {
                        format!("{}:path", pc_id.as_ref().unwrap())
                    } else {
                        format!("{}:path:{}", symbol.scope_id, symbol.id)
                    };

                    for (i, seg) in path_arr.iter().enumerate() {
                        if i == path_arr.len() - 1 && entity.kind != "state" {
                            break;
                        }
                        let seg_str = match seg {
                            serde_json::Value::String(s) => s.clone(),
                            serde_json::Value::Number(n) => n.to_string(),
                            _ => continue,
                        };

                        // Skip index 0/1 for state arrays
                        if entity.kind == "state" && (seg_str == "0" || seg_str == "1") {
                            continue;
                        }

                        if i == path_arr.len() - 1 && entity.kind == "state" {
                            break;
                        }

                        let group_id = format!("{}:{}", path_prefix, seg_str);
                        if !added_combos.contains(&group_id) {
                            ins_combo
                                .execute(params![
                                    group_id,
                                    seg_str,
                                    "path-group",
                                    current_parent,
                                    None::<String>,
                                    14.0,
                                    1,
                                    seg_str,
                                    None::<String>,
                                    None::<String>
                                ])
                                .unwrap();
                            added_combos.insert(group_id.clone());
                        }
                        current_parent = Some(group_id.clone());
                        path_prefix = group_id;
                    }
                    pc_id = current_parent;
                }
            }
        }

        if block_scope.is_none() {
            // Skip standalone nodes for hook entities whose destructured children
            // already produce a source-group combo with a better display label
            // (e.g. "{ t }" is redundant when a "useTranslation" source-group
            // with child "t" already exists).
            let is_entity_level = symbol.path.is_none();
            let has_source_group = entity.kind == "hook"
                && hook_entities_with_paths.contains(&entity.id)
                && is_entity_level;

            if !has_source_group {
                let node_type = if entity.kind == "normal" {
                    if entity.item_type.as_deref() == Some("function") {
                        "function"
                    } else {
                        "variable"
                    }
                } else {
                    &entity.kind
                };

                let is_memo = entity
                    .data_json
                    .as_ref()
                    .and_then(|dj| serde_json::from_str::<serde_json::Value>(dj).ok())
                    .and_then(|v| v.get("memo").and_then(|m| m.as_bool()))
                    .unwrap_or(false)
                    || entity.kind == "memo";

                let display_name = if is_memo {
                    format!("{} (memo)", symbol.name)
                } else {
                    symbol.name.clone()
                };

                ins_node
                    .execute(params![
                        symbol.id,
                        symbol.name,
                        node_type,
                        pc_id,
                        None::<String>,
                        14.0,
                        display_name,
                        None::<String>,
                        None::<String>
                    ])
                    .unwrap();
                added_nodes.insert(symbol.id.clone());
            }
        }

        ins_detail
            .execute(params![
                block_scope
                    .map(|s| s.id.clone())
                    .unwrap_or(symbol.id.clone()),
                file_info.map(|f| f.path.clone()),
                file_info.and_then(|f| f.project_path.clone()),
                entity.line.unwrap_or(0),
                entity.column.unwrap_or(0),
                entity.data_json
            ])
            .unwrap();
    }

    // 3. Renders
    for render in &renders {
        let file_info = file_info_map.get(&render.file_id);
        let parent_scope = scope_by_entity
            .get(render.parent_entity_id.as_str())
            .copied();
        if lazy
            && !parent_scope
                .map(|s| is_scope_content_visible(&s.id))
                .unwrap_or(false)
        {
            continue;
        }

        let mut pc_id = render
            .parent_render_id
            .clone()
            .or(parent_scope.map(|s| s.id.clone()));

        if pc_id.is_none() && use_package_combos {
            if let Some(fi) = file_info.as_ref() {
                if let Some(pkg_id) = &fi.package_id {
                    let pkg_cid = format!("package:{}", pkg_id);
                    if added_combos.contains(&pkg_cid) {
                        pc_id = Some(pkg_cid);
                    }
                }
            }
        }

        if render.parent_render_id.is_none() {
            // Check if this root render should be parented under an entry point
            // instead of its parent scope (works even when parent_scope is None,
            // e.g. for JSX inside createRoot(...).render(...))
            let entry_override = entry_combo_by_file
                .get(&render.file_id)
                .filter(|(_, comp)| comp.as_deref() == Some(render.tag.as_str()))
                .map(|(ep_id, _)| ep_id.clone());

            if let Some(ep_id) = entry_override {
                let rg_id = format!("render-group-{}", ep_id);
                if !added_combos.contains(&rg_id) {
                    conn.execute(
                        "INSERT INTO out_combos (id, name, type, parent_id, color, radius, collapsed, display_name, git_status, meta_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                        params![rg_id, "render", "render-group", ep_id, None::<String>, 18.0, 1, "render", None::<String>, None::<String>],
                    ).unwrap();
                    added_combos.insert(rg_id.clone());
                }
                pc_id = Some(rg_id);
            } else if let Some(ps) = parent_scope {
                let rg_id = format!("render-group-{}", ps.id);
                if !added_combos.contains(&rg_id) {
                    conn.execute(
                        "INSERT INTO out_combos (id, name, type, parent_id, color, radius, collapsed, display_name, git_status, meta_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                        params![rg_id, "render", "render-group", ps.id, None::<String>, 18.0, 1, "render", None::<String>, None::<String>],
                    ).unwrap();
                    added_combos.insert(rg_id.clone());
                }
                pc_id = Some(rg_id);
            }
        }

        let combo_type = match render.kind.as_str() {
            "attribute" => "attribute",
            _ => "render",
        };

        conn.execute(
            "INSERT INTO out_combos (id, name, type, parent_id, color, radius, collapsed, display_name, git_status, meta_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![render.id, render.tag, combo_type, pc_id, None::<String>, 14.0, 1, render.tag, None::<String>, None::<String>],
        ).unwrap();

        ins_detail
            .execute(params![
                render.id,
                file_info.map(|f| f.path.clone()),
                file_info.and_then(|f| f.project_path.clone()),
                render.line.unwrap_or(0),
                render.column.unwrap_or(0),
                render.data_json
            ])
            .unwrap();

        added_combos.insert(render.id.clone());

        // If the render's id matches a known entity, create an edge
        // from the component's scope combo to the render combo
        if let Some(scope_id) = entity_to_scope.get(&render.id) {
            let e_id = format!("{}-{}-render", scope_id, &render.id);
            edge_map.insert(
                e_id,
                (
                    scope_id.clone(),
                    render.id.clone(),
                    "render".to_string(),
                    1,
                    Vec::new(),
                ),
            );
        }
    }

    // 4. Hook Specific Nodes (Effects) and 5. Relations -> Edges
    // Generic Relations
    for rel in &relations {
        if rel.kind == "parent-child" {
            continue;
        }

        // Rewrite CallHookVariable entity IDs to their SourceGroup combo
        // IDs so the edge originates from the existing SourceGroup visual
        // node rather than a separate entity node that doesn't exist.
        let from_id = if rel.from_id.contains(":callhook:") {
            let suffix = format!(":source:{}", rel.from_id);
            added_combos
                .iter()
                .find(|c| c.ends_with(&suffix))
                .cloned()
                .unwrap_or_else(|| rel.from_id.clone())
        } else {
            rel.from_id.clone()
        };

        add_edge_local(
            &from_id,
            &rel.to_id,
            &rel.kind,
            &rel.kind,
            rel.data_json.as_deref(),
            &redirection_map,
            &scope_redirect,
            &added_combos,
            &var_parent_map,
            &mut edge_map,
        );
    }

    // Hook metadata: Effects and ReactDeps
    for entity in &entities {
        if lazy {
            let top = scope_top_level
                .get(&entity.scope_id)
                .map(String::as_str)
                .unwrap_or(entity.scope_id.as_str());
            if !expanded_ids.contains(top) && !expanded_ids.contains(entity.scope_id.as_str()) {
                continue;
            }
        }
        // Find the prefix for monorepos
        let prefix = if entity.id.starts_with("workspace:") {
            let parts: Vec<&str> = entity.id.split(':').collect();
            if parts.len() >= 3 {
                format!("{}:{}:", parts[0], parts[1])
            } else {
                "".to_string()
            }
        } else {
            "".to_string()
        };

        if let Some(dj) = &entity.data_json {
            if let Ok(dj_json) = serde_json::from_str::<serde_json::Value>(dj) {
                // useEffect / useLayoutEffect
                if let Some(effects) = dj_json["effects"].as_object() {
                    for (eff_id_raw, eff_val) in effects {
                        let eff_id = format!("{}{}", prefix, eff_id_raw);
                        let eff_name = eff_val["name"].as_str().unwrap_or("useEffect");
                        let line = eff_val["loc"]["line"].as_i64().unwrap_or(0) as i32;
                        let col = eff_val["loc"]["column"].as_i64().unwrap_or(0) as i32;

                        // Use block scope of the parent component/hook as combo_id
                        let combo_id = scope_by_entity
                            .get(entity.id.as_str())
                            .map(|s| s.id.clone())
                            .unwrap_or_else(|| entity.scope_id.clone());

                        ins_combo
                            .execute(params![
                                eff_id,
                                eff_name,
                                "effect",
                                combo_id,
                                None::<String>,
                                14.0,
                                1, // collapsed
                                eff_name,
                                None::<String>,
                                None::<String>
                            ])
                            .unwrap();
                        added_combos.insert(eff_id.clone());

                        let file_info = scope_by_id
                            .get(entity.scope_id.as_str())
                            .and_then(|scope| file_info_map.get(&scope.file_id));

                        ins_detail
                            .execute(params![
                                eff_id,
                                file_info.map(|f| f.path.clone()),
                                file_info.and_then(|f| f.project_path.clone()),
                                line,
                                col,
                                None::<String>
                            ])
                            .unwrap();

                        if let Some(deps) = eff_val["reactDeps"].as_array() {
                            for dep in deps {
                                if let Some(dep_id_raw) = dep["id"].as_str() {
                                    let dep_id = format!("{}{}", prefix, dep_id_raw);
                                    add_edge_local(
                                        &dep_id,
                                        &eff_id,
                                        "usage-read",
                                        "usage-read",
                                        None,
                                        &redirection_map,
                                        &scope_redirect,
                                        &added_combos,
                                        &var_parent_map,
                                        &mut edge_map,
                                    );
                                }
                            }
                        }
                    }
                }
                // reactDeps on hook result (useMemo / useCallback)
                if let Some(deps) = dj_json["reactDeps"].as_array() {
                    // Find the symbol associated with this entity
                    if let Some(sym) = symbol_by_entity.get(entity.id.as_str()).copied() {
                        for dep in deps {
                            if let Some(dep_id_raw) = dep["id"].as_str() {
                                let dep_id = format!("{}{}", prefix, dep_id_raw);
                                add_edge_local(
                                    &dep_id,
                                    &sym.id,
                                    "react-dep",
                                    "dependency",
                                    None,
                                    &redirection_map,
                                    &scope_redirect,
                                    &added_combos,
                                    &var_parent_map,
                                    &mut edge_map,
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    // Dedup render edges: remove if source combo is inside target's combo tree
    // For each removed edge where source has a scope combo, add scope→source edge
    let render_ids: Vec<String> = edge_map
        .iter()
        .filter(|(_, (_, _, k, _, _))| k == "render")
        .map(|(id, _)| id.clone())
        .collect();

    for e_id in render_ids {
        let entry = edge_map.remove(&e_id);
        if let Some((source, target, kind, count, usages)) = entry {
            let mut redundant = false;
            if added_combos.contains(&source) && added_combos.contains(&target) {
                let mut current: Option<String> = Some(source.clone());
                while let Some(c) = current.as_deref() {
                    if c == target {
                        redundant = true;
                        break;
                    }
                    current = conn
                        .query_row(
                            "SELECT parent_id FROM out_combos WHERE id = ?1",
                            params![c],
                            |row| row.get::<_, Option<String>>(0),
                        )
                        .ok()
                        .flatten();
                }
            }
            if redundant {
                if let Some(scope_combo) = scope_redirect.get(&source) {
                    let new_id = format!("{}-{}-{}", scope_combo, &source, &kind);
                    edge_map.insert(
                        new_id,
                        (
                            scope_combo.clone(),
                            source.clone(),
                            kind.clone(),
                            count,
                            usages,
                        ),
                    );
                }
            } else {
                edge_map.insert(e_id, (source, target, kind, count, usages));
            }
        }
    }

    // In lazy mode, edges whose endpoints are not loaded are aggregated onto
    // the nearest visible combo instead of being dropped.
    if lazy {
        let visible_endpoint = |id: &str| -> Option<String> {
            if added_nodes.contains(id) || added_combos.contains(id) {
                return Some(id.to_string());
            }
            let scope_id = if scope_top_level.contains_key(id) {
                Some(id)
            } else if let Some(scope) = symbol_scope.get(id) {
                Some(*scope)
            } else if let Some(entity) = entity_by_id.get(id) {
                Some(entity.scope_id.as_str())
            } else if let Some(scope) = render_scope.get(id) {
                Some(*scope)
            } else if let Some(scope) = external_scope.get(id) {
                Some(scope.as_str())
            } else {
                None
            };
            let scope_id = scope_id?;
            let top = top_level_scope_id(scope_id);
            if added_combos.contains(&top) {
                return Some(top);
            }
            if use_package_combos {
                if let Some(package_combo) = package_combo_for_scope(scope_id) {
                    if added_combos.contains(&package_combo) {
                        return Some(package_combo);
                    }
                }
            }
            if added_combos.contains(scope_id) {
                return Some(scope_id.to_string());
            }
            None
        };

        let mut exact: HashMap<String, (String, String, String, i32, Vec<serde_json::Value>)> =
            HashMap::new();
        let mut aggregated: HashMap<(String, String, String), (i32, Vec<serde_json::Value>)> =
            HashMap::new();
        for (id, (source, target, kind, count, usages)) in edge_map.drain() {
            let Some(visible_source) = visible_endpoint(&source) else {
                continue;
            };
            let Some(visible_target) = visible_endpoint(&target) else {
                continue;
            };
            if visible_source == visible_target {
                continue;
            }
            if visible_source == source && visible_target == target {
                exact.insert(id, (visible_source, visible_target, kind, count, usages));
            } else {
                let entry = aggregated
                    .entry((visible_source, visible_target, kind))
                    .or_insert_with(|| (0, Vec::new()));
                entry.0 += count;
                entry.1.extend(usages);
            }
        }
        for ((source, target, kind), (count, usages)) in aggregated {
            let id = format!("agg:{}:{}:{}", source, target, kind);
            exact.insert(id, (source, target, kind, count, usages));
        }
        edge_map = exact;
    }

    // Flush Edges
    for (id, (source, target, kind, count, usages)) in edge_map {
        let meta = if usages.is_empty() {
            None
        } else {
            Some(serde_json::json!({ "usageCount": count, "usages": usages }).to_string())
        };
        ins_edge
            .execute(params![id, source, target, kind, kind, kind, meta])
            .unwrap();
    }

    drop(ins_detail);
    drop(ins_edge);
    drop(ins_combo);
    drop(ins_node);

    // Serialize back to buffer
    let result = serialize_connection(&conn)?;

    drop(conn);
    std::fs::remove_file(&tmp_path).ok();

    Ok(result)
}
