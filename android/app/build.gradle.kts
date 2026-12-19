plugins { id("com.android.application") }

// CI sets PORTAL_BUILD_TAG to the pushed tag (apk-vX.Y.Z); local builds are "dev" and skip updates.
val buildTag = System.getenv("PORTAL_BUILD_TAG") ?: "dev"
val version = Regex("""(\d+)\.(\d+)\.(\d+)""").find(buildTag)?.destructured
    ?.let { (a, b, c) -> Triple(a.toInt(), b.toInt(), c.toInt()) } ?: Triple(0, 0, 1)
val portalUrl = System.getenv("PORTAL_URL") ?: "http://100.115.171.80:3012"
val keystore = System.getenv("PORTAL_KEYSTORE_FILE")

android {
    namespace = "com.portal.app"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.portal.app"
        minSdk = 31
        targetSdk = 36
        versionName = "${version.first}.${version.second}.${version.third}"
        versionCode = version.first * 10000 + version.second * 100 + version.third
        buildConfigField("String", "BUILD_TAG", "\"$buildTag\"")
        buildConfigField("String", "PORTAL_URL", "\"$portalUrl\"")
        buildConfigField("String", "PORTAL_LAN_URL", "\"${System.getenv("PORTAL_LAN_URL") ?: "http://192.168.0.105:3012"}\"")
    }
    buildFeatures { buildConfig = true }
    signingConfigs {
        if (keystore != null) create("release") {
            storeFile = file(keystore)
            storePassword = System.getenv("PORTAL_KEYSTORE_PASSWORD") ?: "android"
            keyAlias = System.getenv("PORTAL_KEY_ALIAS") ?: "androiddebugkey"
            keyPassword = System.getenv("PORTAL_KEY_PASSWORD") ?: "android"
        }
    }
    buildTypes {
        release {
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("androidx.core:core:1.16.0")
}
