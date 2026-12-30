lib: buildFiles:
lib.fileset.toSource {
  root = ../.;
  fileset = lib.fileset.unions (buildFiles
    ++ [
      ../LICENSE
      ../asset/brand/LICENSE.txt
      ../include
      ../lib
      ../app
      ../web
      ../test
    ]);
}
