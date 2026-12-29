import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "io.prismtest.agent"
    compileSdk = 36

    defaultConfig {
        // Package ID fixed by docs/design/protocol.md section 4.3 and Q3. The instrumentation
        // (PrismInstrumentation) is declared in src/main/AndroidManifest.xml, so this one APK is
        // all the device needs. No testInstrumentationRunner and no androidTest sources: the agent
        // is not a test APK and ships no test framework (docs/design/android-agent.md, "Licences").
        applicationId = "io.prismtest.agent"
        minSdk = 29 // AND-3: Android 10 and later
        // Android 16 (P0-19c). Target-36 behaviour changes apply only on Android 16+ devices; the
        // CI emulators run API 34 and 29. 37 waits for AGP 9 (see the OldTargetApi note in lint).
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
    }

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
        // OldTargetApi: lint wants targetSdk to match the newest stable platform in the SDK it runs
        // with. The ubuntu-latest image has android-37.x installed (P0-19c CI listing), so lint
        // asks for 37, but AGP 8.13 is tested up to compileSdk 36 and AGP 9 needs Gradle 9.1+,
        // whose wrapper needs the official distributionSha256Sum (gradle.org/release-checksums).
        // Remove this once Gradle 9 + AGP 9 + targetSdk 37 land (follow-up to P0-19c).
        disable += "OldTargetApi"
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

kotlin {
    // Replaces the deprecated android { kotlinOptions { } } DSL (KGP 2.0+), whose use of
    // deprecated Gradle API is scheduled to fail in Gradle 9.
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    // No runtime dependencies besides the Kotlin standard library, which the Kotlin plugin adds
    // (org.jetbrains.kotlin:kotlin-stdlib and org.jetbrains:annotations, both Apache 2.0). Keep it
    // that way: anything added here ships in the APK and must be MIT-compatible (CLAUDE.md).
    // See docs/design/android-agent.md, "Licences".

    // JVM unit tests only (testDebugUnitTest). junit:junit is EPL 1.0 and hamcrest-core BSD-3;
    // testImplementation is not on the APK's runtime classpath, so neither ships.
    testImplementation("junit:junit:4.13.2")
}
