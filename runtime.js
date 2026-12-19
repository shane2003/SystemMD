// runtime.js - the two things that differ between your PC and a cloud server:
//   1) WHERE the script keeps its files        -> DATA_DIR  (a persistent volume in the cloud; unset = this folder, exactly as before)
//   2) HOW it connects to PostgreSQL            -> DATABASE_URL (Supabase) or DB_HOST / DB_PORT / DB_NAME / DB_USER / DB_PASSWORD (local Docker, as before)
//
//   const rt = require('./runtime');
//   rt.file('results.csv')     -> <DATA_DIR>/results.csv
//   rt.DATA_DIR                -> the data folder
//   rt.pg                      -> { config, target, hasCredentials, explain(err) }   config = what new Pool(...) needs (incl. ssl)

const fs = require('fs');
const path = require('path');
try { require('dotenv').config({ path: path.join(__dirname, '.env') }); } catch (e) { /* dotenv missing: database.js says so */ }
const env = process.env;

// ---- 1) data folder -------------------------------------------------------------------------------------------
const DATA_DIR = env.DATA_DIR ? path.resolve(env.DATA_DIR) : __dirname;
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { /* reported when a file is written */ }
const file = (...p) => path.join(DATA_DIR, ...p);

// ---- 2) PostgreSQL / Supabase ---------------------------------------------------------------------------------
const OFF = /^(false|0|no|off|disable)$/i;
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|::1|host\.docker\.internal)$/i;

function readConn() {
  const url = String(env.DATABASE_URL || env.SUPABASE_DB_URL || '').trim();
  if (url) {
    let u;
    try { u = new URL(url); } catch (e) { throw new Error('DATABASE_URL is not a valid address (a special character in the password must be %-encoded, e.g. @ -> %40)'); }
    const dec = (s) => { try { return decodeURIComponent(s); } catch (e) { return s; } };
    // parsed here (and the ?query part dropped) so that "?sslmode=require" in a pasted URL can not override the ssl setting below
    return { host: u.hostname, port: Number(u.port) || 5432, database: dec(u.pathname.replace(/^\//, '')) || 'postgres', user: dec(u.username), password: dec(u.password) };
  }
  return { host: env.DB_HOST || 'localhost', port: Number(env.DB_PORT) || 5432, database: env.DB_NAME || 'employee_db', user: env.DB_USER || 'admin', password: env.DB_PASSWORD };
}

function sslFor(host) {
  const mode = String(env.DB_SSL || '').trim();
  if (OFF.test(mode)) return false;
  if (!mode && LOCAL_HOST.test(host)) return false;        // local Docker: no SSL, as before
  // Supabase (any remote host): encrypted. Supabase signs with its own CA, which Node does not know, so unless DB_SSL_CA points at the
  // certificate downloaded from  Supabase > Project Settings > Database > SSL configuration, the connection is encrypted but not verified.
  if (env.DB_SSL_CA) { try { return { ca: fs.readFileSync(path.resolve(env.DB_SSL_CA), 'utf8'), rejectUnauthorized: true }; } catch (e) { console.log('   !! DB_SSL_CA could not be read (' + e.message + '): the connection is encrypted but not verified'); } }
  return { rejectUnauthorized: false };
}

const conn = readConn();
const config = Object.assign({}, conn, {
  ssl: sslFor(conn.host),
  max: Number(env.DB_POOL_MAX) || 3,
  connectionTimeoutMillis: (Number(env.DB_CONNECT_TIMEOUT_SECONDS) || 10) * 1000, // a cloud database is further away than a Docker container
  keepAlive: true,
});
const target = conn.user + '@' + conn.host + ':' + conn.port + '/' + conn.database + (config.ssl ? ' (SSL)' : '');

function explain(e) {
  const code = (e && e.code) || (e && e.errors && e.errors[0] && e.errors[0].code) || '';
  const msg = (e && e.message) || '';
  if (code === 'ECONNREFUSED') return 'connection refused - is the database running / is DB_HOST / DATABASE_URL right?';
  if (code === 'ENOTFOUND' || code === 'ENETUNREACH' || code === 'EAI_AGAIN') return 'cannot reach ' + conn.host + ' (' + code + '). Supabase\'s direct address (db.xxx.supabase.co) is IPv6-only: on a host without IPv6 use the SESSION POOLER address from Supabase > Connect (aws-0-<region>.pooler.supabase.com, user postgres.<project-ref>)';
  if (code === '28P01') return 'wrong user / password in DATABASE_URL (or DB_USER / DB_PASSWORD)';
  if (code === '3D000') return 'database "' + conn.database + '" does not exist';
  if (/tenant or user not found/i.test(msg)) return 'Supabase pooler: "Tenant or user not found" - the user must be  postgres.<project-ref>  (not just postgres) and the region in the host must be your project\'s region';
  if (/self.signed|certificate/i.test(msg)) return 'SSL certificate problem: remove DB_SSL_CA, or point it at the certificate downloaded from Supabase > Project Settings > Database';
  if (/SSL.*required|no pg_hba.conf entry|ssl off/i.test(msg)) return 'the server wants SSL: set DB_SSL=true';
  return msg || code || String(e);
}

module.exports = { DATA_DIR, file, APP_DIR: __dirname, pg: { config, target, explain, hasCredentials: !!conn.password } };
