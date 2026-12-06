import { mountedProfile } from './account-profile-storage.ts'
import { prepareNativeProfile } from './prepare-native-profile.ts'

try {
    prepareNativeProfile(mountedProfile)
    setInterval(() => {}, 30_000)
} catch {
    process.exitCode = 1
}
