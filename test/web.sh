#!/bin/sh
exec node --preserve-symlinks --preserve-symlinks-main --test test/web/*.test.mjs
