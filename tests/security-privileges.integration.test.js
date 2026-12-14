import test from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { pool } from '../src/config/db.js';
import { AuthService } from '../src/services/AuthService.js';
import { EmployeeAdminService } from '../src/services/EmployeeAdminService.js';
import { PasswordResetService } from '../src/services/PasswordResetService.js';
import { verifyPassword } from '../src/services/PasswordSecurityService.js';
import { requireRole } from '../src/middleware/auth.middleware.js';

const isolated = process.env.DB_NAME === 'maka_security_test' &&
  Boolean(process.env.ISOLATED_SECURITY_PGDATA) &&
  String(process.env.DB_HOST).includes('/maka-security-pg-');
const securityTest = (name, run) => test(name, { skip: isolated ? false : 'run through run-security-tests.mjs' }, run);

test.before(async () => {
  if (!isolated) return;
  assert.equal(process.env.DB_NAME, 'maka_security_test');
  assert.equal(process.env.EMAIL_DELIVERY_DISABLED, 'true');
  assert.ok(process.env.ISOLATED_SECURITY_PGDATA);
  const actual = (await pool.query("SELECT current_setting('data_directory') AS value")).rows[0].value;
  assert.equal(realpathSync(actual), realpathSync(process.env.ISOLATED_SECURITY_PGDATA));
});
test.after(() => pool.end());

let sequence = 0;
async function account(role = 'CLIENT', customer = true) {
  const email = `fixture-${++sequence}@test.invalid`;
  const row = (await pool.query(`INSERT INTO users(first_name,email,password_hash,role_id)
    SELECT 'Fixture',$1,'original-test-hash',id FROM roles WHERE name=$2 RETURNING id`, [email,role])).rows[0];
  const customerId = customer ? (await pool.query('INSERT INTO customers(user_id) VALUES($1) RETURNING id', [row.id])).rows[0].id : null;
  return { id: row.id, email, customerId };
}
async function identity(user) {
  return (await pool.query('SELECT password_hash,auth_version,must_change_password FROM users WHERE id=$1',[user.id])).rows[0];
}
function assertNoStaffAccess(auth) {
  assert.equal(auth.role, 'CLIENT');
  let status;
  requireRole('ADMIN','MANAGER')({auth},{status(code){status=code;return {json(){}};}},()=>assert.fail('Old customer token gained staff access'));
  assert.equal(status,403);
}

securityTest('first staff appointment preserves customer access but requires a fresh staff session', async () => {
  const admin = await account('ADMIN',false);
  const client = await account();
  const old = await AuthService.createSessionForUser(client.id);
  await EmployeeAdminService.create({mode:'existing',email:client.email},admin.id);
  assertNoStaffAccess(await AuthService.verifySessionToken(old.token));
  assert.equal((await pool.query('SELECT staff_auth_version FROM employee_profiles WHERE user_id=$1',[client.id])).rows[0].staff_auth_version,1);
  const fresh = await AuthService.createSessionForUser(client.id);
  assert.equal((await AuthService.verifySessionToken(fresh.token)).role,'MANAGER');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM customers WHERE user_id=$1',[client.id])).rows[0].n,1);
});

securityTest('legacy zero-version employee profile cannot upgrade an earlier customer token', async () => {
  const client = await account();
  const old = await AuthService.createSessionForUser(client.id);
  await pool.query("INSERT INTO employee_profiles(user_id,staff_role) VALUES($1,'MANAGER')",[client.id]);
  assertNoStaffAccess(await AuthService.verifySessionToken(old.token));
  const current = await AuthService.createSessionForUser(client.id);
  assert.equal((await AuthService.verifySessionToken(current.token)).role,'MANAGER');
});

securityTest('disable, re-enable and rehire still revoke old staff sessions without removing the customer', async () => {
  const admin = await account('ADMIN',false);
  const client = await account();
  await EmployeeAdminService.create({mode:'existing',email:client.email},admin.id);
  const staff = await AuthService.createSessionForUser(client.id);
  await EmployeeAdminService.setActive(client.id,false,admin.id);
  await assert.rejects(AuthService.verifySessionToken(staff.token));
  assert.equal((await AuthService.createSessionForUser(client.id)).user.role,'CLIENT');
  await EmployeeAdminService.setActive(client.id,true,admin.id);
  const reenabled = await AuthService.createSessionForUser(client.id);
  assert.equal((await AuthService.verifySessionToken(reenabled.token)).role,'MANAGER');
  await EmployeeAdminService.remove(client.id,admin.id);
  await assert.rejects(AuthService.verifySessionToken(reenabled.token));
  const customer = await AuthService.createSessionForUser(client.id);
  await EmployeeAdminService.create({mode:'existing',email:client.email},admin.id);
  assertNoStaffAccess(await AuthService.verifySessionToken(customer.token));
});

for (const [role,profile,enabled] of [['ADMIN',true,true],['MANAGER',true,true],['CLIENT',true,true],['CLIENT',true,false],['ADMIN',false,true],['MANAGER',false,true]]) {
  securityTest(`manager cannot reset staff/customer identity ${role}, profile=${profile}, enabled=${enabled}`, async () => {
    const manager = await account('MANAGER',false);
    const target = await account(role);
    if (profile) await pool.query("INSERT INTO employee_profiles(user_id,staff_role,access_enabled) VALUES($1,$2,$3)",[target.id,role==='ADMIN'?'ADMIN':'MANAGER',enabled]);
    await pool.query("INSERT INTO password_reset_tokens(user_id,token_hash,expires_at) VALUES($1,'fixture-token',NOW()+INTERVAL '10 minutes')",[target.id]);
    const before = await identity(target);
    await assert.rejects(PasswordResetService.resetCustomerByStaff({customerId:target.customerId,actorUserId:manager.id,actorRole:'MANAGER',locale:'uk'}),error=>error.statusCode===403&&error.code==='STAFF_PASSWORD_RESET_FORBIDDEN');
    assert.deepEqual(await identity(target),before);
    assert.equal((await pool.query('SELECT used_at FROM password_reset_tokens WHERE user_id=$1',[target.id])).rows[0].used_at,null);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM customer_history WHERE customer_id=$1',[target.customerId])).rows[0].n,0);
  });
}

securityTest('manager can still reset an ordinary customer and never receives their password', async () => {
  const manager = await account('MANAGER',false);
  const customer = await account();
  const session = await AuthService.createSessionForUser(customer.id);
  const result = await PasswordResetService.resetCustomerByStaff({customerId:customer.customerId,actorUserId:manager.id,actorRole:'MANAGER',locale:'uk'});
  assert.equal(result.temporaryPassword,null);
  assert.equal((await identity(customer)).must_change_password,true);
  await assert.rejects(AuthService.verifySessionToken(session.token));
});

securityTest('concurrent first appointment cannot race the manager password-reset guard', async () => {
  const manager = await account('MANAGER',false);
  const customer = await account();
  const before = await identity(customer);
  const appointment = await pool.connect();
  let outcome;
  try {
    await appointment.query('BEGIN');
    await appointment.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[customer.id]);
    outcome = PasswordResetService.resetCustomerByStaff({customerId:customer.customerId,actorUserId:manager.id,actorRole:'MANAGER',locale:'uk'}).then(value=>({value}),error=>({error}));
    let waiting = false;
    for (let i=0;i<100;i++) {
      waiting = (await pool.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()) AS waiting")).rows[0].waiting;
      if (waiting) break;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.equal(waiting,true,'Reset must reach the locked user before appointment commits');
    await appointment.query("INSERT INTO employee_profiles(user_id,staff_role,staff_auth_version) VALUES($1,'MANAGER',1)",[customer.id]);
    await appointment.query('COMMIT');
  } finally {
    await appointment.query('ROLLBACK');
    appointment.release();
  }
  const result = await outcome;
  assert.equal(result.error?.code,'STAFF_PASSWORD_RESET_FORBIDDEN');
  assert.deepEqual(await identity(customer),before);
});

securityTest('existing administrator password recovery flow remains available', async () => {
  const admin = await account('ADMIN',false);
  const customer = await account();
  await pool.query("INSERT INTO employee_profiles(user_id,staff_role) VALUES($1,'MANAGER')",[customer.id]);
  const result = await PasswordResetService.resetCustomerByStaff({customerId:customer.customerId,actorUserId:admin.id,actorRole:'ADMIN',locale:'uk'});
  assert.match(result.temporaryPassword,/^MAKA-/);
  assert.equal(await verifyPassword(result.temporaryPassword,(await identity(customer)).password_hash),true);
});
