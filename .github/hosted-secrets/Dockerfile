# Applied only to the official release image. The base and Compose builds
# remain independent of the hosted secret provider.
ARG BACKEND_IMAGE=scratch
FROM ${BACKEND_IMAGE}

COPY requirements.lock /opt/hosted-secrets/requirements.lock
RUN /usr/local/bin/python3 -m venv /opt/hosted-secrets/venv \
    && /opt/hosted-secrets/venv/bin/python -m pip install --no-cache-dir \
        --disable-pip-version-check --require-hashes --only-binary=:all: \
        -r /opt/hosted-secrets/requirements.lock \
    && /opt/hosted-secrets/venv/bin/python -I -c "from onepassword.client import Client" \
    && mv /app/scripts/start-service.sh /app/scripts/dispatch-service.sh

COPY inject.py /opt/hosted-secrets/inject.py
COPY --chmod=0755 start-service.sh /app/scripts/start-service.sh
