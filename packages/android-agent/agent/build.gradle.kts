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

    kotlinOptions {
        jvmTarget = "17"
    }

    lint {
        // Plain-text report (build/reports/lint-results-<variant>.txt) so CI can print every
        // warning to its log; the HTML/XML reports are only in the uploaded artifact.
        textReport = true
    }

    testOptions {
        // JVM unit tests must not touch android.* stubs; the protocol layer is pure Kotlin.
        unitTests.isReturnDefaultValues = false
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
