// Runs the native tracking module's pure-Kotlin unit tests on a plain JVM, with no Android SDK and no Expo project, so CI can gate them.
// The real module is built by the app's Android build (../android/build.gradle). This project only compiles the sources that import nothing
// from Android, Expo or Play Services (today Logic.kt and Uploader.kt) and runs the tests in ../android/src/test. A new source file that
// imports android.* or expo.* must be added to the exclude list below, or this build stops compiling and says so.
plugins {
  kotlin("jvm") version "2.0.21"
}

repositories {
  mavenCentral()
}

kotlin {
  jvmToolchain(17)
}

sourceSets {
  main {
    kotlin {
      srcDir("../android/src/main/java")
      exclude("**/Pinger.kt", "**/OcarTrackingModule.kt")
    }
  }
  test {
    kotlin.srcDir("../android/src/test/java")
  }
}

dependencies {
  testImplementation("junit:junit:4.13.2")
  // The same real org.json the module's own Gradle file uses (Android's is a stub on a plain JVM).
  testImplementation("org.json:json:20240303")
}

tasks.test {
  useJUnit()
  // The tests read ../fixtures relative to the Android module directory, exactly as the Android unit test run does.
  workingDir = file("../android")
  testLogging {
    events("passed", "failed", "skipped")
    exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
  }
}
