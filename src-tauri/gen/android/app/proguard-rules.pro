# The native password dialog is called from Rust through JNI and is invisible
# to R8. Keep the class, its entry points, and the callback symbol names.
-keep class com.steempro.vault.NativePasswordPrompt { *; }
-keepclassmembers class com.steempro.vault.NativePasswordPrompt {
    public static void show(...);
}
-keepclasseswithmembernames class * {
    native <methods>;
}
