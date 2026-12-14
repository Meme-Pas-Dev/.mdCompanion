#!/bin/sh
# Numéro de version du projet, sans le « v » (source unique : tauri.conf.json).
cd "$(dirname "$0")/.." && sed -nE 's/^ *"version": *"([^"]+)".*/\1/p' tauri/src-tauri/tauri.conf.json | head -n1
