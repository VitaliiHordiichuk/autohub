// Reuse the existing always-running regression gate. No production .env, DB or
// storage credentials are forwarded to photo tests.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cwd=fileURLToPath(new URL('../../',import.meta.url));
const base={PATH:process.env.PATH,LANG:'C',LC_ALL:'C',TZ:'UTC',NODE_ENV:'test',DOTENV_CONFIG_PATH:'/dev/null',
  DB_HOST:'127.0.0.1',DB_PORT:'1',DB_NAME:'photo_alias_test',DB_USER:'none',DB_PASSWORD:''};
function run(files,env=base){
  const result=spawnSync(process.execPath,['--test','--test-concurrency=1',...files],{cwd,env,stdio:'inherit'});
  if(result.error)throw result.error;
  if(result.status!==0)process.exit(result.status||1);
}
run(['src/controllers/product-placeholder.controller.test.js','src/services/ProductPrimaryImageUrl.test.js',
  'src/services/ProductPlaceholderService.test.js','src/services/PublicProductImageService.test.js',
  'tests/stable-primary-seo.test.js','tests/public-catalog-global-listing.test.js',
  'tests/public-catalog-directions.test.js','src/services/RecentlyViewedProductService.test.js']);
if(process.env.CI==='true' && process.env.MAKA_ARRIVALS_TEST_PORT==='55449'){
  // Fixed disposable PostgreSQL service of the existing Backend CI workflow.
  run(['src/services/ProductPrimaryImageAlias.integration.test.js'],{...base,DB_PORT:'55449',
    DB_NAME:'maka_arrivals_test',DB_USER:'maka_arrivals_ci',DB_PASSWORD:'maka_ci_only'});
}else{
  console.log('Synthetic PostgreSQL migration checks: node scripts/test/run-photo-management-tests.mjs --primary-alias-only');
}
