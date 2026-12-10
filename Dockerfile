FROM python:3.13-slim

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY preview/ ./preview/
ENV PYTHONDONTWRITEBYTECODE=1
ENTRYPOINT ["python3", "-m", "preview.publish"]
