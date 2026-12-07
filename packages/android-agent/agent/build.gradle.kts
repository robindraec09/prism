import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "io.prismtest.agent"
    compileSdk = 35

    defaultConfig {
        // Package ID fixed by docs/design/protocol.md section 4.3 and Q3. The instrumentation
        // (PrismInstrumentation) is declared in src/main/AndroidManifest.xml, so this one APK is
        // all the device needs. No testInstrumentationRunner and no androidTest sources: the agent
        // is not a test APK and ships no test framework (docs/design/android-agent.md, "Licences").
        applicationId = "io.prismtest.agent"
        minSdk = 29 // AND-3: Android 10 and later
        targetSdk = 35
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
        // OldTargetApi only, and no baseline file: targetSdk stays at 35 until P0-19c (targetSdk
        // bump plus AGP upgrade, with device verification after P0-21). Remove this line in
        // P0-19c. Module-wide rather than a //noinspection comment on the targetSdk line: comment
        // suppression in a .kts build file is not proven for this check, and CI is the only run.
        disable += "OldTargetApi"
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
