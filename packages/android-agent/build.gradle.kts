// AGP 8.13 is the newest line that runs on the pinned Gradle 8.14.3 (AGP 9 needs Gradle 9.1+, and
// a Gradle upgrade needs the new distribution's official checksum in gradle-wrapper.properties).
plugins {
    id("com.android.application") version "8.13.2" apply false
    id("org.jetbrains.kotlin.android") version "2.0.21" apply false
}
