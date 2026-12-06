/**
 * Plugin registration for the native host.
 *
 * This is the module's own registration surface: the host loads the content
 * types the plugin publishes and validates the tenant guarantee on each one.
 * It does not start Strapi, and it does not claim to be a Strapi host.
 */

import { isPlainObject, refuse } from '../utils/refusal.ts'
import plugin from '../server/src/index.ts'

export const PLUGIN_NAME = 'quicksilver'

export interface RegisteredContentType {
  uid: string
  collectionName: string
  singularName: string
  attributes: string[]
}

/**
 * Validate and register the plugin's content types. A schema without a
 * required, non-configurable `tenantId` is refused: the repository can only
 * enforce tenant isolation over records that carry one.
 */
export function registerPluginContentTypes(): RegisteredContentType[] {
  const registered: RegisteredContentType[] = []
  const collectionNames = new Set<string>()

  for (const [name, candidate] of Object.entries(plugin.contentTypes)) {
    if (!isPlainObject(candidate) || !isPlainObject(candidate.schema)) {
      refuse('invalid-input', `Plugin content type ${name} has no schema.`)
    }
    const schema = candidate.schema
    const info = schema.info
    if (!isPlainObject(info) || typeof info.singularName !== 'string' || info.singularName.trim() === '') {
      refuse('invalid-input', `Plugin content type ${name} has no singular name.`)
    }
    if (typeof schema.collectionName !== 'string' || schema.collectionName.trim() === '') {
      refuse('invalid-input', `Plugin content type ${name} has no collection name.`)
    }
    if (collectionNames.has(schema.collectionName)) {
      refuse('invalid-input', `Plugin content type ${name} reuses collection ${schema.collectionName}.`)
    }
    collectionNames.add(schema.collectionName)

    const attributes = schema.attributes
    if (!isPlainObject(attributes)) refuse('invalid-input', `Plugin content type ${name} has no attributes.`)
    const tenant = attributes.tenantId
    if (
      !isPlainObject(tenant) ||
      tenant.type !== 'string' ||
      tenant.required !== true ||
      tenant.configurable !== false
    ) {
      refuse('invalid-input', `Plugin content type ${name} must declare a required, non-configurable tenantId.`)
    }

    registered.push({
      uid: `plugin::${PLUGIN_NAME}.${info.singularName}`,
      collectionName: schema.collectionName,
      singularName: info.singularName,
      attributes: Object.keys(attributes).sort(),
    })
  }

  if (registered.length === 0) refuse('invalid-input', 'The plugin registered no content types.')
  return registered.sort((a, b) => a.uid.localeCompare(b.uid))
}
