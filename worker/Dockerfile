FROM python:3.12-slim
ENV PIP_NO_CACHE_DIR=1 PYTHONUNBUFFERED=1 U2NET_HOME=/models NUMBA_CACHE_DIR=/tmp/numba HOME=/tmp
RUN pip install "rembg[cpu]" pillow requests
# download the cut-out model at build time (rembg keeps it in U2NET_HOME)
ARG REMBG_MODEL=birefnet-general
RUN python -c "from rembg import new_session; new_session('${REMBG_MODEL}')" && chmod -R a+rX /models && mkdir -p /tmp/numba && chmod -R a+rwX /tmp/numba
COPY wardrobe_worker.py /app/wardrobe_worker.py
USER 1000:1000
CMD ["python", "/app/wardrobe_worker.py"]
