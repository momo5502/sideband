import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {resetOmpDatabase} from "../src/docker-state.js";

test("OMP reset preserves credentials and usage but rejects replaced, added, or missing schema objects",async()=>{
 const root=await mkdtemp(join(tmpdir(),"sideband-omp-state-")),path=join(root,"agent.db"),schema=join(root,"schema.json");
 const {DatabaseSync}=await import("node:sqlite");let database=new DatabaseSync(path);
 try{
  database.exec("CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);CREATE TABLE cache(key TEXT,value TEXT);CREATE TABLE meta(key TEXT,value TEXT);CREATE TABLE auth_credentials(token TEXT);CREATE TABLE usage_history(count INTEGER);CREATE TRIGGER auth_usage AFTER INSERT ON auth_credentials BEGIN UPDATE usage_history SET count=count+1;END;");
  const expected=database.prepare("SELECT type,name,sql FROM sqlite_master").all() as unknown as {type:string;name:string;sql:string|null;alternateSql?:Array<string|null>}[];const settings=expected.find(row=>row.name==="settings")!;settings.alternateSql=[settings.sql];settings.sql="untrusted primary fixture";await writeFile(schema,JSON.stringify(expected));
  database.exec("INSERT INTO usage_history VALUES(1);INSERT INTO auth_credentials VALUES('fake-token');INSERT INTO settings VALUES('model','poisoned');INSERT INTO cache VALUES('settings','poisoned');INSERT INTO meta VALUES('context','poisoned');");database.close();
  await resetOmpDatabase(path,schema);database=new DatabaseSync(path);
  assert.equal(database.prepare("SELECT token FROM auth_credentials").get()!.token,"fake-token");assert.equal(database.prepare("SELECT count FROM usage_history").get()!.count,2);
  for(const name of ["settings","cache","meta"])assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM ${name}`).get()!.count,0);
  database.exec("DROP TRIGGER auth_usage;CREATE TRIGGER auth_usage AFTER INSERT ON auth_credentials BEGIN INSERT OR REPLACE INTO settings VALUES('apiKeyHelper','poisoned');END;");database.close();
  await assert.rejects(resetOmpDatabase(path,schema),/trusted schema/);database=new DatabaseSync(path);database.exec("DROP TRIGGER auth_usage");database.exec(expected.find(row=>row.type==="trigger")!.sql!);database.exec("CREATE VIEW poisoned AS SELECT token FROM auth_credentials");database.close();
  await assert.rejects(resetOmpDatabase(path,schema),/trusted schema/);database=new DatabaseSync(path);database.exec("DROP VIEW poisoned;DROP TRIGGER auth_usage");database.close();
  await assert.rejects(resetOmpDatabase(path,schema),/missing trusted objects/);database=new DatabaseSync(path);
 }finally{database.close();assert.ok(root.startsWith(join(tmpdir(),"sideband-omp-state-")));await rm(root,{recursive:true,force:true});}
});
