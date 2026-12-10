plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.encedo.onchato.ring"
    compileSdk = 36

    defaultConfig {
        minSdk = 34
        consumerProguardFiles("consumer-rules.pro")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    kotlinOptions {
        jvmTarget = "1.8"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.9.0")
    implementation("androidx.appcompat:appcompat:1.6.0")
    // FCM WITHOUT the google-services Gradle plugin and without
    // google-services.json: the app starts Firebase by hand (RingCore.start)
    // with the network profile's client config, and only once the person has
    // turned the ring on. No Analytics.
    implementation("com.google.firebase:firebase-messaging:24.1.0")
    // GoogleApiAvailability: whether this phone can receive FCM at all.
    implementation("com.google.android.gms:play-services-base:18.5.0")
    implementation(project(":tauri-android"))
}
