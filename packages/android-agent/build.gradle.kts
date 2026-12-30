// AGP 9.5 (P0-19c): supports compileSdk up to 37 and needs Gradle 9.6.0+ (the wrapper pins 9.9.4
// with its official checksum). AGP 9 compiles Kotlin itself ("built-in Kotlin"), so the
// org.jetbrains.kotlin.android plugin is no longer applied; AGP brings its own Kotlin Gradle plugin.
plugins {
    id("com.android.application") version "9.5.3" apply false
}
