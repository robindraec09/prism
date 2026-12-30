// No org.jetbrains.kotlin.android plugin: AGP 9 compiles Kotlin itself (built-in Kotlin, P0-19c).
plugins {
    id("com.android.application")
}

android {
    namespace = "io.prismtest.agent"
    compileSdk = 37

    defaultConfig {
        // Package ID fixed by docs/design/protocol.md section 4.3 and Q3. The instrumentation
        // (PrismInstrumentation) is declared in src/main/AndroidManifest.xml, so this one APK is
        // all the device needs. No testInstrumentationRunner and no androidTest sources: the agent
        // is not a test APK and ships no test framework (docs/design/android-agent.md, "Licences").
        applicationId = "io.prismtest.agent"
        minSdk = 29 // AND-3: Android 10 and later
        // Android 17 (P0-19c), the newest stable platform, so Lint's OldTargetApi check passes
        // without a suppression. Target-37 behaviour changes apply only on Android 17+ devices;
        // the CI emulators run API 34 and 29.
        targetSdk = 37
        versionCode = 1
        versionName = "0.1.0"
    }

    // Java and Kotlin bytecode target 17: with built-in Kotlin, the Kotlin jvmTarget follows
    // targetCompatibility, so no separate kotlin { compilerOptions } block is needed.
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        // Plain-text report (build/reports/lint-results-<variant>.txt) so CI can print every
        // warning to its log; the HTML/XML reports are only in the uploaded artifact.
        textReport = true
        // Any new Lint warning fails the build (P0-19b). Fix it, or suppress that one issue at the
        // narrowest scope (tools:ignore / @SuppressLint) with a comment saying why.
        warningsAsErrors = true
        abortOnError = true
        // AndroidGradlePluginVersion: a network lookup of the newest Gradle/AGP release, so any
        // new upstream patch would fail unrelated PRs under warningsAsErrors. Gradle is pinned with
        // its official checksum on purpose; version bumps go through the roadmap.
        disable += "AndroidGradlePluginVersion"
    }

    testOptions {
        // JVM unit tests must not touch android.* stubs; the protocol layer is pure Kotlin.
        unitTests.isReturnDefaultValues = false
    }
}

dependencies {
    // No runtime dependencies besides the Kotlin standard library, which AGP's built-in Kotlin adds
    // (org.jetbrains.kotlin:kotlin-stdlib and org.jetbrains:annotations, both Apache 2.0). Keep it
    // that way: anything added here ships in the APK and must be MIT-compatible (CLAUDE.md).
    // See docs/design/android-agent.md, "Licences".

    // JVM unit tests only (testDebugUnitTest). junit:junit is EPL 1.0 and hamcrest-core BSD-3;
    // testImplementation is not on the APK's runtime classpath, so neither ships.
    testImplementation("junit:junit:4.13.2")
}
