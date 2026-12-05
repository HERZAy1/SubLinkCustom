/**
 * Renderer barrel: rule assembly, profile documents and provider documents.
 */
export {
  AUTO_GROUP,
  buildRules,
  catalogViewFromCatalog,
  catalogViewFromMap,
  collectUsedKeys,
  FINAL_GROUP,
  findBaseKeys,
  MAIN_GROUP,
  type BaseKeys,
  type CatalogView,
} from './rules';
export { extractPayloadEntries, renderProfile, type RenderExtras } from './profile';
export {
  DEFAULT_TEST_URL,
  planProxyGroups,
  type GroupPlan,
  type PlanContext,
  type PlanSubscription,
} from './plan';
export { renderProviderDocument, type ProviderDocumentInput } from './provider';
export { slugify, uniqueSlug } from './slug';
