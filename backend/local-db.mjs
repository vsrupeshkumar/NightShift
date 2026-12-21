// Test adapter only. Production uses the managed D1 binding.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
export function localDB(){
 const db=new DatabaseSync(':memory:');
 db.exec(readFileSync(new URL('./drizzle/0000_workspace.sql',import.meta.url),'utf8'));
 db.exec(readFileSync(new URL('./drizzle/0001_teams.sql',import.meta.url),'utf8'));
 db.exec(readFileSync(new URL('./drizzle/0002_public_cache.sql',import.meta.url),'utf8'));
 return {prepare(sql){
 const stmt=db.prepare(sql);
 return {bind(...args){return {first:()=>stmt.get(...args),all:()=>({results:stmt.all(...args)}),run:()=>stmt.run(...args)}}};
 }};
}
