// Prism reference Android app (P1-49): the app the Android reference specs drive
// (tests/reference/android, P1-54). A separate Gradle build from the agent
// (packages/android-agent), so the two never share a dependency graph or a licence allowlist.
pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "prism-reference-android"
include(":app")
