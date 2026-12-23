import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Play upload key: kept OUTSIDE the repo (default ~/.vhmon-signing/keystore.properties, or $VHMON_SIGNING).
// Never commit the keystore or its password. Without it, release builds are simply unsigned.
val signingProps = Properties().apply {
    val f = file(System.getenv("VHMON_SIGNING") ?: "${System.getProperty("user.home")}/.vhmon-signing/keystore.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}

android {
    namespace = "app.vhmon" // code package only (Kotlin cannot use `in` unquoted); users see applicationId
    compileSdk = 36

    defaultConfig {
        applicationId = "in.vitacasahealth.vhmon" // reverse of vitacasahealth.in; permanent once on Play
        minSdk = 26          // Android 8: oldest phones we target
        targetSdk = 36       // Play: new apps must target the latest Android (16)
        versionCode = 2
        versionName = "0.1.1"
        buildConfigField("String", "DEFAULT_SERVER", "\"https://vhmon.onrender.com\"")
        // Old phones are ARM (many 32-bit). Dropping x86 keeps the APK small.
        ndk { abiFilters += listOf("armeabi-v7a", "arm64-v8a") }
    }

    signingConfigs {
        if (signingProps.getProperty("storeFile") != null) create("upload") {
            storeFile = file(signingProps.getProperty("storeFile"))
            storePassword = signingProps.getProperty("storePassword")
            keyAlias = signingProps.getProperty("keyAlias")
            keyPassword = signingProps.getProperty("keyPassword")
        }
    }

    buildTypes {
        debug { manifestPlaceholders["cleartext"] = "true" }    // allows http://<laptop-ip>:8080 for local tests
        release {
            manifestPlaceholders["cleartext"] = "false"
            isMinifyEnabled = false
            signingConfigs.findByName("upload")?.let { signingConfig = it }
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
