// Same AGP and Gradle as packages/android-agent (P0-19c, #114): AGP 9.5.3, which supports
// compileSdk up to 37 and needs Gradle 9.6.0+ (the wrapper pins 9.9.4 with its official checksum).
// AGP 9 compiles Kotlin itself ("built-in Kotlin"), so org.jetbrains.kotlin.android is not applied.
// The Compose compiler plugin must match that built-in Kotlin version (2.2.10).
plugins {
    id("com.android.application") version "9.5.3" apply false
    id("org.jetbrains.kotlin.plugin.compose") version "2.2.10" apply false
}
