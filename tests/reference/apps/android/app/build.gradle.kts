import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "io.prismtest.reference"
    compileSdk = 35

    defaultConfig {
        // The package the reference specs launch (README.md, "Contract").
        applicationId = "io.prismtest.reference"
        minSdk = 29 // AND-3: Android 10 and later
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
    }

    buildFeatures {
        compose = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        textReport = true
        // As in the agent (P0-19b): any new Lint warning fails the build. Fix it, or suppress that
        // one issue at the narrowest scope with a comment saying why.
        warningsAsErrors = true
        abortOnError = true
        // Version-freshness checks only. They compare our pinned versions with whatever Google
        // Maven and Maven Central publish today, so they would turn this build red on a day when
        // nothing in the repository changed. Version bumps are deliberate PRs (as P0-19c is for
        // the agent), not lint failures.
        disable += listOf(
            "GradleDependency",
            "NewerVersionAvailable",
            "AndroidGradlePluginVersion",
            "OldTargetApi",
        )
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    // Runtime dependencies: AndroidX (Compose, Activity) and what they pull in, all Apache 2.0.
    // CI checks the APK's runtime classpath against an allowlist of Apache-2.0 groups (ci.yml,
    // job reference-android-app); anything else fails the build. README.md, "Licences".
    implementation(platform("androidx.compose:compose-bom:2024.12.01"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.activity:activity-compose:1.9.3")
}
