module.exports = ({ config }) => {
  // Estas reglas entraron porque react-native-maps 1.29 arrastraba WorkManager
  // 2.9.1 y Room 2.5.0, y en el release de SDK 58 R8 (AGP 9, full mode) borraba
  // el constructor sin argumentos que WorkManager instancia por reflexión: el
  // proceso moría en InitializationProvider, antes de que arrancara React.
  //
  // Esa dependencia ya no está —el mapa ahora es MapLibre— así que la causa
  // original desapareció. Se mantienen igual: son keep-rules inocuas, y lo
  // único que probaría que sobran es un build de release que arranque. Si
  // alguien las saca, que sea verificándolo con un APK de producción; un build
  // de desarrollo no corre R8 y no lo detecta.
  const plugins = Array.isArray(config.plugins) ? [...config.plugins] : [];
  plugins.push([
    'expo-build-properties',
    {
      android: {
        extraProguardRules: [
          '-keep class * extends androidx.room.RoomDatabase { <init>(); }',
          '-keep class * extends androidx.work.InputMerger { <init>(); }',
        ].join('\n'),
      },
    },
  ]);

  return {
    ...config,
    plugins,
  };
};
