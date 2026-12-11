import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// The app's own version (the shell; the screens come from CineHarbor on the Mac and update with it).
val appVersion = rootProject.file("VERSION").readText().trim()
val parts = appVersion.split(".").map { it.toInt() }
val appVersionCode = parts[0] * 10000 + parts[1] * 100 + parts[2]

// A test build for the owner's phone (.github/workflows/android-test.yml) gives its own version with
// -Pch.versionCode=… -Pch.versionName=…: the code of the app already published, so the app's updater leaves
// the test build alone and the next real release (a higher code) installs over it; and a name such as
// 1.7.0-test.12, so the page's Settings show which build is on the phone. Without them: VERSION, as always.
val testVersionCode: Int? = providers.gradleProperty("ch.versionCode").orNull?.let { v ->
    v.trim().toIntOrNull()?.takeIf { it > 0 } ?: error("ch.versionCode must be a whole number above 0, not \"$v\"")
}
val testVersionName: String? = providers.gradleProperty("ch.versionName").orNull?.let { v ->
    v.trim().takeIf { it.isNotEmpty() } ?: error("ch.versionName must not be empty")
}

// Release signing comes from the environment (CI); a local build is signed with the debug key.
val keystorePath: String? = System.getenv("CH_KEYSTORE")

android {
    namespace = "app.cineharbor.android"
    compileSdk = 35

    defaultConfig {
        applicationId = "app.cineharbor.android"
        minSdk = 24
        targetSdk = 35
        versionCode = testVersionCode ?: appVersionCode
        versionName = testVersionName ?: appVersion
    }

    signingConfigs {
        if (keystorePath != null) {
            create("release") {
                storeFile = file(keystorePath)
                storePassword = System.getenv("CH_KEYSTORE_PASSWORD")
                keyAlias = "cineharbor"
                keyPassword = System.getenv("CH_KEYSTORE_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = if (keystorePath != null) signingConfigs.getByName("release") else signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    // Sound on the phone (PhoneSoundPlayer): Media3's player. A strong reason for the app's first library: it keeps the
    // sound's place from the audio output's own timestamps (Bluetooth's delay included), changes the speed without
    // changing the pitch, and plays both a stream of sound and Plex's HLS. Doing this by hand on AudioTrack is far more
    // code that cannot be tried without a phone.
    implementation("androidx.media3:media3-exoplayer:1.4.1")
    implementation("androidx.media3:media3-exoplayer-hls:1.4.1")
    // Offline copies for a flight: the player of a copy on the phone needs the usual controls (play, seek, subtitles,
    // next episode). Media3's own screen part, of the same version as the player above.
    implementation("androidx.media3:media3-ui:1.4.1")
    // Offline copies: copying on Wi-Fi in the background that survives the app being closed and the phone restarting,
    // and the reports sent as soon as any network is back. Android's own scheduler (Google's, small); by hand it would
    // be a service, an alarm and a network watch, none of them testable without a phone.
    implementation("androidx.work:work-runtime-ktx:2.10.5")
    // Plain JVM tests of the app's decisions (Rules.kt); they need no phone.
    testImplementation("junit:junit:4.13.2")
}
