plugins { id("com.android.library") apply false }

// Properties.store uses Java's proper Windows colon/backslash escaping. Flutter
// generates this local file before Gradle; the normalized values are identical.
val localPaths = file("local.properties")
if (localPaths.exists() && localPaths.readLines().any { it.matches(Regex("^(sdk.dir|flutter.sdk)=[A-Za-z]:.*")) }) {
    val properties = java.util.Properties()
    localPaths.inputStream().use { properties.load(it) }
    localPaths.outputStream().use { properties.store(it, "Local Flutter and Android SDK paths") }
}

allprojects {
    repositories {
        google()
        mavenCentral()
    }
}

val newBuildDir: Directory =
    rootProject.layout.buildDirectory
        .dir("../../build")
        .get()
rootProject.layout.buildDirectory.value(newBuildDir)

subprojects {
    configurations.configureEach {
        // Android calls the retained Java 1.23 runtime; the Dart wrapper only
        // serves Windows. Its old Android AAR duplicates libonnxruntime.so.
        exclude(group = "com.gtbluesky.onnxruntime", module = "onnxruntime")
    }
    val newSubprojectBuildDir: Directory = newBuildDir.dir(project.name)
    project.layout.buildDirectory.value(newSubprojectBuildDir)
    // The ONNX Dart package's Android stub declares SDK33; Flutter's current
    // embedding depends on newer AndroidX. All libraries use our SDK36 floor.
    afterEvaluate {
        extensions.findByType(com.android.build.gradle.LibraryExtension::class.java)?.compileSdk = 36
    }
}
subprojects {
    project.evaluationDependsOn(":app")
}

tasks.register<Delete>("clean") {
    delete(rootProject.layout.buildDirectory)
}
