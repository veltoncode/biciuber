// Runs only against a fresh disposable PostgreSQL cluster, never a production URL.
import EmbeddedPostgres from 'embedded-postgres';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
const server = net.createServer();
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
await new Promise(resolve => server.close(resolve));
const dir = await mkdtemp(join(tmpdir(), 'bicitaxi-security-'));
const db = new EmbeddedPostgres({ databaseDir: join(dir, 'data'), port, user: 'postgres', password: 'local-test', persistent: false, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
let client;
let count = 0;
const check = (condition, message) => { assert.ok(condition, message); count++; };
try {
  await db.initialise();
  await db.start();
  client = db.getPgClient();
  await client.connect();
  await client.query(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth; CREATE SCHEMA extensions;
    -- Minimal local doubles for hosted Vault/pg_net; never make real HTTP calls.
    CREATE SCHEMA vault; CREATE SCHEMA net;
    CREATE TABLE vault.test_secrets(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),name text UNIQUE,decrypted_secret text);
    CREATE VIEW vault.decrypted_secrets AS SELECT * FROM vault.test_secrets;
    CREATE FUNCTION vault.create_secret(new_secret text,new_name text,new_description text DEFAULT NULL,new_key_id uuid DEFAULT NULL)
    RETURNS uuid LANGUAGE sql AS $$ INSERT INTO vault.test_secrets(name,decrypted_secret) VALUES(new_name,new_secret) RETURNING id $$;
    CREATE FUNCTION net.http_post(url text,body jsonb DEFAULT '{}',params jsonb DEFAULT '{}',headers jsonb DEFAULT '{}',timeout_milliseconds integer DEFAULT 2000)
    RETURNS bigint LANGUAGE sql AS $$ SELECT 1::bigint $$;
    CREATE EXTENSION pgcrypto SCHEMA extensions;
    CREATE TABLE auth.users(id uuid PRIMARY KEY, email text, raw_app_meta_data jsonb, raw_user_meta_data jsonb);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb $$;
    GRANT USAGE ON SCHEMA public, auth TO anon, authenticated;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
    CREATE PUBLICATION supabase_realtime;
  `);
  for (const name of (await readdir(new URL('../supabase/migrations/', import.meta.url))).filter(n => n.endsWith('.sql')).sort()) {
    if (name === '20261203000000_p0_security.sql') {
      // Production has this manually installed boolean-returning RPC.
      await client.query(`CREATE FUNCTION public.set_driver_availability(p_session_token uuid,p_is_available boolean)
        RETURNS boolean LANGUAGE sql AS $$ SELECT false $$`);
    }
    await client.query(await readFile(new URL('../supabase/migrations/' + name, import.meta.url), 'utf8'));
    console.log('Migration OK:', name);
  }
  async function role(name, sql, params = []) {
    await client.query('SET ROLE ' + name);
    try { return await client.query(sql, params); }
    finally { await client.query('RESET ROLE'); }
  }
  async function denied(name, sql, params = []) {
    await assert.rejects(() => role(name, sql, params)); count++;
  }
  const admin = '11111111-1111-4111-8111-111111111111';
  const user = '22222222-2222-4222-8222-222222222222';
  await client.query('INSERT INTO auth.users(id) VALUES ($1),($2)', [admin,user]);
  await client.query("INSERT INTO public.profiles(id,role) VALUES ($1,'admin'),($2,'user')", [admin,user]);
  await role('anon', `SELECT public.register_driver('Teste','5591999999999','TEST')`);
  const driver = (await client.query('SELECT * FROM public.drivers')).rows[0];
  check(driver.status === 'pending' && driver.pin_hash === null && driver.is_available === false, 'registration fixes privileged fields');
  await denied('anon', `INSERT INTO public.drivers(name,phone,status) VALUES ('Injected','5591888888888','approved')`);
  await denied('anon', 'SELECT * FROM public.driver_sessions');
  await denied('anon', 'INSERT INTO public.driver_sessions(driver_id) VALUES ($1)', [driver.id]);
  await denied('anon', 'SELECT * FROM public.passenger_bans');
  await denied('anon', 'SELECT * FROM public.rides');
  await denied('anon', 'SELECT public.admin_approve_driver($1,$2)', [driver.id,'123456']);
  await denied('anon', 'SELECT public.get_pending_rides(NULL)');
  await client.query(`SELECT set_config('request.jwt.claim.sub',$1,false), set_config('request.jwt.claims','{"user_metadata":{"role":"admin"}}',false)`, [user]);
  check((await role('authenticated','SELECT public.is_admin() AS allowed')).rows[0].allowed === false, 'user metadata cannot elevate role');
  await denied('authenticated', 'SELECT public.admin_approve_driver($1,$2)', [driver.id,'123456']);
  check((await role('authenticated',"UPDATE public.drivers SET status='approved' WHERE id=$1",[driver.id])).rowCount === 0, 'ordinary user cannot update drivers');
  check((await role('authenticated','DELETE FROM public.drivers WHERE id=$1',[driver.id])).rowCount === 0, 'ordinary user cannot delete drivers');
  await client.query("SELECT set_config('request.jwt.claim.sub',$1,false)",[admin]);
  await denied('authenticated','SELECT public.admin_approve_driver($1,NULL)',[driver.id]);
  await role('authenticated','SELECT public.admin_approve_driver($1,$2)',[driver.id,'123456']);
  for (const pin of [null,'','000000']) await denied('anon','SELECT * FROM public.driver_login($1,$2)',['5591999999999',pin]);
  const token = (await role('anon','SELECT * FROM public.driver_login($1,$2)',['5591999999999','123456'])).rows[0].session_token;
  check(!!token, 'correct PIN creates session');
  const payload = ['Passageiro','5591777777777','Origem','Destino',1,false,null,null,null];
  const ride = (await role('anon','SELECT * FROM public.create_ride($1,$2,$3,$4,$5,$6,$7,$8,$9)',payload)).rows[0];
  const queue = (await role('anon','SELECT * FROM public.get_pending_rides($1)',[token])).rows;
  check(queue.length === 1 && !('public_tracking_token' in queue[0]) && !('passenger_phone' in queue[0]),'queue does not expose bearer token or phone');
  check((await role('anon','SELECT * FROM public.get_tracked_ride($1,$2)',[ride.id,user])).rowCount === 0, 'wrong tracking token cannot read ride');
  check((await role('anon','SELECT * FROM public.get_tracked_ride($1,$2)',[ride.id,ride.public_tracking_token])).rowCount === 1, 'passenger can read own ride');
  await role('anon','SELECT public.set_driver_availability($1,true)',[token]);
  const directory = (await role('anon','SELECT * FROM public.get_available_drivers()')).rows;
  check(directory.length === 1 && directory[0].phone === '5591999999999' && !('pin_hash' in directory[0]) && !('cpf' in directory[0]), 'public contact directory excludes credentials and CPF');
  await denied('anon', 'SELECT * FROM public.push_devices');
  await denied('anon', 'SELECT * FROM public.ride_live_locations');
  const endpoint = 'https://fcm.googleapis.com/fcm/send/test-browser';
  const pushSql = 'SELECT public.upsert_push_subscription($1,$2,$3,$4,$5,$6,$7,$8) AS token';
  const driverPush = [endpoint,'A'.repeat(88),'B'.repeat(24),'DRIVER',token,null,null,null];
  await denied('anon',pushSql,[...driverPush.slice(0,4),null,null,null,null]);
  await denied('anon',pushSql,['https://localhost/private',...driverPush.slice(1)]);
  const deviceToken = (await role('anon',pushSql,driverPush)).rows[0].token;
  check(!!deviceToken,'driver registers an authorized push device');
  await denied('anon',pushSql,driverPush);
  const passengerPush = [endpoint,'A'.repeat(88),'B'.repeat(24),'PASSENGER',null,ride.id,ride.public_tracking_token,deviceToken];
  await denied('anon',pushSql,[...passengerPush.slice(0,6),user,deviceToken]);
  await role('anon',pushSql,passengerPush);
  const secondRide = (await role('anon','SELECT * FROM public.create_ride($1,$2,$3,$4,$5,$6,$7,$8,$9)',payload)).rows[0];
  await role('anon',pushSql,[...passengerPush.slice(0,5),secondRide.id,secondRide.public_tracking_token,deviceToken]);
  check((await client.query('SELECT * FROM public.push_subscriptions WHERE endpoint=$1 AND is_active',[endpoint])).rowCount===3,'one browser keeps driver and two passenger bindings');
  await denied('anon','SELECT public.disable_push_subscription($1,$2)',[endpoint,user]);
  check((await role('anon',"SELECT public.disable_push_subscription($1,$2,'DRIVER') AS removed",[endpoint,deviceToken])).rows[0].removed===false,'driver logout preserves passenger push');
  check((await client.query('SELECT * FROM public.push_subscriptions WHERE endpoint=$1',[endpoint])).rowCount===2,'only driver binding is removed');
  await role('anon',pushSql,[...driverPush.slice(0,7),deviceToken]);
  const sub = (await client.query("SELECT id FROM public.push_subscriptions WHERE endpoint=$1 AND user_type='DRIVER'",[endpoint])).rows[0].id;
  await denied('anon',"SELECT public.claim_push_delivery($1,$2,'NEW_RIDE')",[sub,ride.id]);
  const claim = async () => (await role('service_role',"SELECT public.claim_push_delivery($1,$2,'NEW_RIDE') AS state",[sub,ride.id])).rows[0].state;
  check(await claim()==='claimed','backend claims delivery');
  check(await claim()==='busy','concurrent delivery is excluded');
  await role('service_role',"SELECT public.finish_push_delivery($1,$2,'NEW_RIDE',true)",[sub,ride.id]);
  check(await claim()==='sent','acknowledged delivery is deduplicated');
  await denied('anon','SELECT public.publish_ride_location($1,$2,0,0,5)',[ride.id,token]);
  await role('anon','SELECT * FROM public.accept_ride($1,$2)',[ride.id,token]);
  check((await role('anon','SELECT * FROM public.get_driver_rides($1)',[token])).rows[0].id === ride.id,'driver can restore accepted ride');
  await denied('anon','SELECT public.publish_ride_location($1,$2,0,0,5)',[ride.id,user]);
  await denied('anon','SELECT public.publish_ride_location($1,$2,95,0,5)',[ride.id,token]);
  await role('anon','SELECT public.publish_ride_location($1,$2,-0.15,-50.38,10)',[ride.id,token]);
  check((await role('anon','SELECT * FROM public.read_ride_location($1,$2)',[ride.id,user])).rowCount===0,'GPS rejects incorrect passenger token');
  check((await role('anon','SELECT * FROM public.read_ride_location($1,$2)',[ride.id,ride.public_tracking_token])).rowCount===1,'passenger reads authorized GPS sample');
  await client.query("UPDATE public.ride_live_locations SET updated_at=now()-interval '31 seconds'");
  check((await role('anon','SELECT * FROM public.read_ride_location($1,$2)',[ride.id,ride.public_tracking_token])).rowCount===0,'stale GPS sample is hidden');
  await role('anon','SELECT public.publish_ride_location($1,$2,0,0,5)',[ride.id,token]);
  await role('anon','SELECT public.stop_ride_location($1,$2)',[ride.id,token]);
  check((await client.query('SELECT * FROM public.ride_live_locations')).rowCount===0,'stop removes GPS sample');
  await role('anon','SELECT public.publish_ride_location($1,$2,0,0,5)',[ride.id,token]);
  // Exercise contention on the same driver through two independent connections.
  await role('anon','SELECT * FROM public.cancel_ride($1,$2)',[ride.id,ride.public_tracking_token]);
  check((await client.query('SELECT * FROM public.ride_live_locations')).rowCount===0,'cancellation removes GPS sample');
  const otherRide = (await role('anon','SELECT * FROM public.create_ride($1,$2,$3,$4,$5,$6,$7,$8,$9)',payload)).rows[0];
  const thirdRide = (await role('anon','SELECT * FROM public.create_ride($1,$2,$3,$4,$5,$6,$7,$8,$9)',payload)).rows[0];
  const connections = [db.getPgClient(), db.getPgClient()];
  try {
    for (const c of connections) { await c.connect(); await c.query('SET ROLE anon'); }
    const results = await Promise.allSettled(connections.map((c,i) => c.query(
      'SELECT * FROM public.accept_ride($1,$2)', [i ? thirdRide.id : otherRide.id, token])));
    check(results.filter(r => r.status === 'fulfilled').length === 1, 'same driver cannot accept two rides concurrently');
  } finally { await Promise.all(connections.map(c => c.end())); }
  await client.query("UPDATE public.driver_sessions SET expires_at = now() - interval '1 second' WHERE id=$1",[token]);
  await denied('anon','SELECT * FROM public.get_pending_rides($1)',[token]);
  await client.query("UPDATE public.driver_sessions SET expires_at = now() + interval '1 day' WHERE id=$1",[token]);
  await role('authenticated','SELECT public.admin_ban_driver($1)',[driver.id]);
  await denied('anon','SELECT * FROM public.get_driver_rides($1)',[token]);
  await denied('anon',"SELECT * FROM public.update_driver_ride_status($1,'DRIVER_ARRIVING',$2)",[ride.id,token]);
  await role('authenticated','SELECT public.admin_approve_driver($1,$2)',[driver.id,'654321']);
  const nextToken = (await role('anon','SELECT * FROM public.driver_login($1,$2)',['5591999999999','654321'])).rows[0].session_token;
  await role('anon','SELECT public.driver_logout($1)',[nextToken]);
  await denied('anon','SELECT * FROM public.get_driver_rides($1)',[nextToken]);
  check((await client.query("SELECT has_function_privilege('anon','public.cleanup_inactive_push_subscriptions(integer)','EXECUTE') AS allowed")).rows[0].allowed === false,'maintenance RPC is private');
  await denied('anon',"SELECT public.is_ride_push_webhook_authorized('Bearer invalid')");
  check((await role('service_role',"SELECT public.is_ride_push_webhook_authorized('Bearer invalid') AS ok")).rows[0].ok===false,'invalid webhook token fails closed');
  const webhookToken=(await client.query("SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name='bicitaxi_ride_push_webhook'")).rows[0].decrypted_secret;
  check((await role('service_role','SELECT public.is_ride_push_webhook_authorized($1) AS ok',['Bearer '+webhookToken])).rows[0].ok===true,'Vault credential authorizes backend webhook');
  console.log(`${count} security checks passed.`);
} finally {
  await client?.end();
  await db.stop();
  await rm(dir, {recursive:true, force:true});
}
