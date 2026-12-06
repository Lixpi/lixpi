import { basename } from 'node:path'
import {
    allocateProfile,
    ClaudeProfileNotAllocated,
    existingProfile,
    opaqueId,
    prepareProfileRoot,
    profileRoot,
    reportClaudeSignInRequired,
} from './account-profile-storage.ts'

const [, , operation, scope] = process.argv

if (
    typeof scope !== 'string'
    || !opaqueId.test(scope)
    || (operation !== 'allocate' && operation !== 'existing')
)
    process.exit(1)

try {
    process.umask(0o077)

    if (operation === 'allocate') {
        prepareProfileRoot(profileRoot)
        allocateProfile(profileRoot, scope)
    }

    const allocation = existingProfile(profileRoot, scope)
    // Only the numeric owner and the opaque mount selector leave this process.
    process.stdout.write(
        JSON.stringify({
            uid: allocation.uid,
            profile: basename(allocation.path),
        }),
    )
} catch (error) {
    if (
        operation === 'existing'
        && error instanceof ClaudeProfileNotAllocated
    )
        reportClaudeSignInRequired()
    else
        process.exitCode = 1
}
