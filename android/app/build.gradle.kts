plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "app.vhmon" // code package only (Kotlin cannot use `in` unquoted); users see applicationId
    compileSdk = 35

    defaultConfig {
        applicationId = "in.vitacasahealth.vhmon" // reverse of vitacasahealth.in; permanent once on Play
        minSdk = 26          // Android 8: oldest phones we target
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
        buildConfigField("String", "DEFAULT_SERVER", "\"https://vhmon.onrender.com\"")
        // Old phones are ARM (many 32-bit). Dropping x86 keeps the APK small.
        ndk { abiFilters += listOf("armeabi-v7a", "arm64-v8a") }
    }

    buildTypes {
        debug { manifestPlaceholders["cleartext"] = "true" }    // allows http://<laptop-ip>:8080 for local tests
        release {
            manifestPlaceholders["cleartext"] = "false"
            isMinifyEnabled = false
        }
    }
    buildFeatures { buildConfig = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin { jvmToolchain(17) }

dependencies {
    implementation("io.getstream:stream-webrtc-android:1.3.10") // prebuilt libwebrtc, org.webrtc API
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}
