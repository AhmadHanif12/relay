import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
}

android {
    namespace = "app.relay"
    compileSdk = 35
    defaultConfig {
        applicationId = "app.relay"
        minSdk = 29
        targetSdk = 35
        versionName = "0.1.45.21"
        // From versionName, so every build (local 4-part ones too) installs as an update: 0.1.45.21 -> 145021.
        // Holds while minor and patch stay under 100 and the 4th part under 1000.
        versionCode = versionName!!.split('.').map { it.toInt() }.let { v -> v[0] * 10_000_000 + v[1] * 100_000 + v[2] * 1_000 + v.getOrElse(3) { 0 } }
        // Seed machine for updaters from <=0.1.3. Set relay.legacyUrl in ~/.gradle/gradle.properties or local.properties (not in git).
        val legacyUrl = (findProperty("relay.legacyUrl") as String?)
            ?: rootProject.file("local.properties").takeIf { it.exists() }
                ?.let { f -> Properties().apply { f.inputStream().use { load(it) } }.getProperty("relay.legacyUrl") }
            ?: ""
        buildConfigField("String", "LEGACY_URL", "\"${legacyUrl.replace("\\", "").replace("\"", "")}\"")
    }
    // Release key lives outside the repo: relay.signing.* in ~/.gradle/gradle.properties. Without it (contributors), debug-sign.
    val ks = (findProperty("relay.signing.storeFile") as String?)?.let(::file)?.takeIf { it.exists() }
    signingConfigs {
        if (ks != null) create("release") {
            storeFile = ks
            storePassword = findProperty("relay.signing.password") as String
            keyAlias = (findProperty("relay.signing.alias") as String?) ?: "relay"
            keyPassword = storePassword
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.getByName(if (ks != null) "release" else "debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures { compose = true; buildConfig = true }
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2024.12.01")
    implementation(composeBom)
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.animation:animation")
    implementation("androidx.compose.ui:ui-tooling-preview")
    debugImplementation("androidx.compose.ui:ui-tooling")
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.navigation:navigation-compose:2.8.5")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.8.7")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.7.3")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    testImplementation("junit:junit:4.13.2")
}
