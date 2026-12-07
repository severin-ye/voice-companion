import groovy.json.JsonSlurper

plugins {
    id("com.android.application")
    id("dev.flutter.flutter-gradle-plugin")
}

val product = JsonSlurper().parse(file("../../../package.json")) as Map<*, *>
val productVersion = product["version"].toString()
val segments = productVersion.split('.').map { it.toInt() }

android {
    namespace = "com.severin.sumoer"
    compileSdk = 36
    ndkVersion = "28.2.13676358"
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    defaultConfig {
        applicationId = "com.severin.sumoer"
        minSdk = 26
        targetSdk = 36
        versionCode = segments[0] * 1000000 + segments[1] * 1000 + segments[2]
        versionName = productVersion
        testInstrumentationRunner = "com.severin.sumoer.testing.PairingUpgradeInstrumentation"
    }
    sourceSets.getByName("main").assets.srcDir("../../assets")
    // PIE CLI binaries must be extracted intact for nativeLibraryDir execution.
    sourceSets.getByName("main").jniLibs.srcDir("../../generated/easytier/jniLibs")
    sourceSets.getByName("main").assets.srcDir("../../generated/easytier/assets")
    packaging { jniLibs {
        useLegacyPackaging = true
        keepDebugSymbols += "**/libeasytier.so"
    } }
    signingConfigs {
        create("release") {
            val keyPath = System.getenv("SUMOER_ANDROID_KEYSTORE")
            val passwordPath = System.getenv("SUMOER_ANDROID_PASSWORD_FILE")
            if (!keyPath.isNullOrBlank() && !passwordPath.isNullOrBlank()) {
                storeFile = file(keyPath)
                storePassword = file(passwordPath).readText(Charsets.UTF_8).trim()
                keyAlias = "sumoer"
                keyPassword = storePassword
            }
        }
    }
    buildTypes { release {
        signingConfig = signingConfigs.getByName("release")
        proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
    } }
    testBuildType = "release"
}

flutter { source = "../.." }

dependencies {
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("com.microsoft.onnxruntime:onnxruntime-android:1.23.2")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20180813")
}
val verifyReleaseSigning = tasks.register("verifyReleaseSigning") {
    doLast {
        require(!System.getenv("SUMOER_ANDROID_KEYSTORE").isNullOrBlank() && !System.getenv("SUMOER_ANDROID_PASSWORD_FILE").isNullOrBlank()) {
            "Release requires a private persistent keystore and password file."
        }
    }
}
tasks.configureEach { if (name == "preReleaseBuild") dependsOn(verifyReleaseSigning) }
