import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Optional: keep build outputs outside the source tree (set TETHER_BUILD_ROOT).
System.getenv("TETHER_BUILD_ROOT")?.let { root -> layout.buildDirectory.set(file("$root/app")) }

// Signing: watch/keystore.properties (never committed) or TETHER_KEYSTORE_* env vars.
val ksProps = Properties().apply {
    val f = rootProject.file("keystore.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}
fun ks(name: String): String? = ksProps.getProperty(name) ?: System.getenv("TETHER_KEYSTORE_" + name.uppercase())

android {
    namespace = "com.greywolf.tether"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.greywolf.tether"
        minSdk = 30          // Wear OS 3
        targetSdk = 34
        versionCode = 1
        versionName = "1.0.0"
        resourceConfigurations += listOf("en")
    }

    signingConfigs {
        create("release") {
            val path = ks("file")
            if (path != null) {
                storeFile = file(path)
                storePassword = ks("password")
                keyAlias = ks("alias") ?: "tether"
                keyPassword = ks("keyPassword") ?: ks("password")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if (ks("file") != null) signingConfig = signingConfigs.getByName("release")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures { buildConfig = true }
    dependenciesInfo { includeInApk = false; includeInBundle = false }
    testOptions {
        unitTests.isIncludeAndroidResources = true
        unitTests.all {
            it.maxHeapSize = "512m"
            it.jvmArgs("-XX:+UseSerialGC", "-XX:TieredStopAtLevel=1")
            it.systemProperty("robolectric.pixelCopyRenderMode", "hardware")
            providers.gradleProperty("torque.robolectricDir").orNull?.let { dir ->
                it.systemProperty("robolectric.offline", "true")
                it.systemProperty("robolectric.dependency.dir", dir)
            }
            it.systemProperty("tether.shots", rootProject.file("../screenshots/watch").absolutePath)
            it.systemProperty("tether.vectors", rootProject.file("../test/vectors/crypto-vectors.json").absolutePath)
            it.testLogging { events("passed", "failed", "skipped"); exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL }
        }
    }
    packaging {
        resources.excludes += setOf("/META-INF/**", "kotlin/**", "DebugProbesKt.bin", "okhttp3/internal/publicsuffix/NOTICE")
    }
}

dependencies {
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20231013")
    testImplementation("org.robolectric:robolectric:4.18.1")
}
