# Firebase finds its components by reflection (ComponentDiscovery reads the
# registrars from manifest meta-data and calls their no-argument constructor).
# R8 sees no caller and strips the constructor - the ML Kit crash of 0.8.19
# (plugins/barcode-scanner/android/consumer-rules.pro). Same rule, here too, so
# the ring does not depend on the scanner being linked.
-keep class * implements com.google.firebase.components.ComponentRegistrar {
    <init>();
}
