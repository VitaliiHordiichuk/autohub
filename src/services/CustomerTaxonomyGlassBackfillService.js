import { pool } from "../config/db.js";
import { CustomerTaxonomyRepository } from "../repositories/CustomerTaxonomyRepository.js";
import { CustomerTaxonomyAssignmentService } from "./CustomerTaxonomyAssignmentService.js";
import { resolveCustomerTaxonomy } from "./CustomerTaxonomyResolver.js";
import { classifyMercedesGlass, GLASS_CATEGORY_BY_TYPE } from "./MercedesGlassClassification.js";

export function buildGlassBackfillPlan({ products, memberships, rules }) {
  const plan = { outstanding: [], alreadyClassified: [], preserved: [], review: [] };
  for (const product of products) {
    const { typeCode } = classifyMercedesGlass(product);
    if (!typeCode) continue;
    const target = GLASS_CATEGORY_BY_TYPE[typeCode];
    const rows = memberships.filter(row => row.productId === product.id);
    const primaries = rows.filter(row => row.isPrimary && ['AUTO_APPROVED','MANUAL_APPROVED'].includes(row.approvalStatus));
    const detail = { productId: product.id, article: product.article, name: product.name, targetCategory: target };
    if (primaries.length > 1) { plan.review.push({ ...detail, reason: 'DUPLICATE_PRIMARY' }); continue; }
    const current = primaries[0];
    if (current?.assignmentSource === 'MANUAL' || current?.approvalStatus === 'MANUAL_APPROVED') {
      plan.preserved.push({ ...detail, reason: 'MANUAL' }); continue;
    }
    if (current?.categorySlug === target) { plan.alreadyClassified.push(detail); continue; }
    if (rows.some(row => row.categorySlug === target && row.approvalStatus === 'REJECTED')) {
      plan.preserved.push({ ...detail, reason: 'REJECTED_TARGET' }); continue;
    }
    const safeRoot = current?.categorySlug === 'body-glass' && current.assignmentSource === 'EPC_FALLBACK'
      && current.confidence === 'MEDIUM' && current.approvalStatus === 'AUTO_APPROVED'
      && current.ruleCode === null && current.ruleVersion === null;
    if (current && !safeRoot) { plan.review.push({ ...detail, reason: 'OTHER_APPROVED_PRIMARY' }); continue; }
    const resolution = resolveCustomerTaxonomy({ product, rules, existingMemberships: [], assignmentOrigin: 'BACKFILL' });
    const proposal = resolution.proposals.find(item => item.isPrimary && item.category.slug === target
      && item.confidence === 'HIGH' && item.approvalStatus === 'AUTO_APPROVED');
    if (!proposal || resolution.conflicts.length) { plan.review.push({ ...detail, reason: 'RULE_OR_CATEGORY_UNAVAILABLE' }); continue; }
    plan.outstanding.push({ ...detail, state: safeRoot ? 'UPGRADE_SAFE_ROOT' : 'INSERT', categoryId: proposal.category.id });
  }
  plan.outstanding.sort((a, b) => a.productId - b.productId);
  return plan;
}

export async function runGlassBackfill({ mode='DRY_RUN', confirmation=null, expectedCount=null,
  dbPool=pool, repository=CustomerTaxonomyRepository, assignmentService=CustomerTaxonomyAssignmentService }={}) {
  if (!['DRY_RUN','APPLY'].includes(mode)) throw new Error('Unsupported glass backfill mode');
  if (mode==='APPLY' && (confirmation!=='CUSTOMER_TAXONOMY_GLASS' || !Number.isSafeInteger(expectedCount) || expectedCount<0)) {
    throw new Error('APPLY requires CUSTOMER_TAXONOMY_GLASS and the reviewed expectedCount');
  }
  const client = await dbPool.connect();
  try {
    await client.query(mode==='APPLY' ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const products=await repository.listProductsForPreview(client), rules=await repository.listActiveRules(client);
    const plan=buildGlassBackfillPlan({ products, rules, memberships:await repository.listMemberships(client) });
    const report={ mode, applied:0, ...plan };
    const integrity=await repository.getBackfillVerification(client);
    if (integrity.duplicatePrimary!==0 || integrity.orphanRule!==0 || integrity.inactiveTarget!==0) throw new Error('Invalid existing memberships: glass backfill stopped');
    if (mode==='DRY_RUN') { await client.query('ROLLBACK'); return report; }
    if (plan.review.some(item=>item.reason==='RULE_OR_CATEGORY_UNAVAILABLE')) throw new Error('Apply migration 137 and review the glass rules before backfill');
    if (plan.outstanding.length!==expectedCount) throw new Error(`Expected ${expectedCount} changes, found ${plan.outstanding.length}`);
    for (const target of plan.outstanding) {
      await repository.lockProductForAssignment(target.productId,client);
      const product=await repository.findProductForResolution(target.productId,client);
      const currentMemberships=await repository.listMembershipsForProduct(target.productId,client,{lock:true});
      const checked=buildGlassBackfillPlan({products:[product],rules,memberships:currentMemberships}).outstanding[0];
      if (!checked || checked.state!==target.state || checked.categoryId!==target.categoryId) throw new Error(`Glass candidate changed: ${target.productId}`);
      const resolution=resolveCustomerTaxonomy({product,rules,existingMemberships:currentMemberships,assignmentOrigin:'BACKFILL'});
      const result=await assignmentService.applyResolutionInTransaction({productId:target.productId,resolution,
        assignmentOrigin:'BACKFILL',allowApprovedPrimaryReplacement:target.state==='UPGRADE_SAFE_ROOT',
        approvedPrimaryReplacementReason:target.state==='UPGRADE_SAFE_ROOT'?'Verified glass number and name':null},
      {db:client,repository});
      if (!result.applied.some(row=>row.isPrimary&&row.customerCategoryId===target.categoryId)) throw new Error(`Glass assignment failed: ${target.productId}`);
      report.applied++;
    }
    const after=await repository.getBackfillVerification(client);
    if (after.duplicatePrimary!==0 || after.orphanRule!==0 || after.inactiveTarget!==0) throw new Error('Glass backfill verification failed');
    const remaining=buildGlassBackfillPlan({products,rules,memberships:await repository.listMemberships(client)}).outstanding;
    if (remaining.length) throw new Error('Glass backfill left unapplied candidates');
    await client.query('COMMIT');return report;
  } catch(error) { await client.query('ROLLBACK');throw error; }
  finally { client.release(); }
}
