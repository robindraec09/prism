// No org.jetbrains.kotlin.android plugin: AGP 9 compiles Kotlin itself (built-in Kotlin).
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "io.prismtest.reference"
    compileSdk = 37

    defaultConfig {
        // The package the reference specs launch (README.md, "Contract").
        applicationId = "io.prismtest.reference"
        minSdk = 29 // AND-3: Android 10 and later
        // Android 17, as the agent (P0-19c), so Lint's OldTargetApi check passes without a
        // suppression. Target-37 behaviour changes apply only on Android 17+ devices.
        targetSdk = 37
        versionCode = 1
        versionName = "0.1.0"
    }

    buildFeatures {
        compose = true
    }

    // Java and Kotlin bytecode target 17: with built-in Kotlin, the Kotlin jvmTarget follows
    // targetCompatibility, so no separate kotlin { compilerOptions } block is needed.
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        // AGP 9 always writes the plain-text report (build/reports/lint-results-<variant>.txt),
        // which CI prints; `textReport = true` is deprecated. As in the agent (P0-19b): any new
        // Lint warning fails the build. Fix it, or suppress that one issue at the narrowest scope
        // with a comment saying why.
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
        )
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
    constraints {
        // The Lint checks bundled with the lifecycle release that Activity 1.9.3 and Compose pull
        // in (2.6.2), and with 2.9.0, reference a Lint API that AGP 9.5's Lint removed
        // (ObsoleteLintCustomCheck, an error under warningsAsErrors). 2.11.1, the newest stable
        // release on Google Maven on 2026-12-31 (read in CI, commit 72857e0, reverted next), is
        // used instead. Lifecycle aligns all its artifacts to one version, so one constraint
        // moves them all. Compose stays on its BOM: Compose 1.13 needs compileSdk 37.1, and the
        // app compiles against 37.0 like the agent.
        implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.11.1") {
            because("the Lint checks of older lifecycle releases do not load under AGP 9 Lint")
        }
    }
}
