#!/bin/sh
# Preserve the image CMD and Railway's explicit start command.
exec /opt/hosted-secrets/venv/bin/python -I -B /opt/hosted-secrets/inject.py
