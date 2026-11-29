import {
    type CapabilityAgentEntry,
} from '@lixpi/capability-system/backend'
import {
    getAuthorizedCapabilityRecords,
    readAuthorizedCapabilityManifestSnapshot,
    readAuthorizedCapabilityResourceSnapshot,
} from '../models/capability.ts'

export const participantSkillResources = async (
    entries: readonly CapabilityAgentEntry[],
    moduleIds: Set<string>,
    userId:string,
    organizationId:string,
    uri?:string,
) => {
    const requester = {
        userId,
        organizationIds:[organizationId],
    }
    const skills = entries.filter(entry => entry.kind === 'skill' && entry.owner.kind === 'module' && moduleIds.has(entry.owner.moduleId))
    const records = await getAuthorizedCapabilityRecords({
        requester,
        capabilityIds:skills.flatMap(entry => entry.kind === 'skill' ? [entry.capabilityId] : []),
    })
    const resources = []

    for (const skill of skills) {
        if (skill.kind !== 'skill')
            continue

        const record = records.get(skill.capabilityId)

        if (!record)
            continue

        const { manifest } = await readAuthorizedCapabilityManifestSnapshot({
            record,
            requester,
        })

        for (const resource of manifest.resources) {
            const name = skill.bundle.files[resource.resourceId]

            if (
                !name
                || (!resource.mediaType.startsWith('text/') && !['application/json', 'application/schema+json'].includes(resource.mediaType))
            )
                continue

            const address = `lixpi-skill://bundle/${encodeURIComponent(skill.capabilityId)}/${encodeURIComponent(resource.resourceId)}`

            if (uri === address) {
                const { bytes } = await readAuthorizedCapabilityResourceSnapshot({
                    record,
                    manifest,
                    resourceId:resource.resourceId,
                    requester,
                })

                if (bytes.byteLength > 48_000)
                    throw new Error('MCP_RESOURCE_TOO_LARGE')

                return {contents:[{
                    uri:address,
                    mimeType:resource.mediaType,
                    text:new TextDecoder('utf-8', {fatal:true}).decode(bytes),
                }]}
            }

            resources.push({
                name,
                uri:address,
                mimeType:resource.mediaType,
            })
        }
    }

    if (uri !== undefined)
        throw new Error('MCP_RESOURCE_UNAVAILABLE')

    return { resources }
}
