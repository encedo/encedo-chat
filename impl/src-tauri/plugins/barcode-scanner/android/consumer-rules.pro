# Rules this plugin hands to the app's R8 run (consumerProguardFiles).
#
# ML KIT FINDS ITS PARTS BY REFLECTION, AND R8 CANNOT SEE THAT.
# At start-up MlKitInitProvider asks ComponentDiscovery for every registrar
# named in the merged manifest and creates each one through its no-argument
# constructor. Nothing calls those constructors in code, so R8 in a release
# build removed them, and the registrars failed one by one:
#
#   Could not instantiate com.google.mlkit.vision.barcode.internal.BarcodeRegistrar
#   Caused by: java.lang.NoSuchMethodException: ...BarcodeRegistrar.<init> []
#
# (likewise CommonComponentRegistrar and VisionCommonRegistrar). ML Kit then
# ran without its components and the first scan died on a null:
# "Attempt to read from field 'ef1 db1.a' on a null object reference in method
# 'void l2.run()'" - every release APK and Play build up to 0.8.19, measured
# on a phone and reproduced on the arm64 emulator 2026-12-09. A debug build
# does not run R8, which is why it never showed there.
#
# Keep the constructor of every registrar, by the interface ComponentDiscovery
# instantiates and, as a second hold, by ML Kit's own naming.
-keep class * implements com.google.firebase.components.ComponentRegistrar {
    <init>();
}
-keep class com.google.mlkit.**.*Registrar {
    <init>();
}
