FROM nginx:stable
COPY nginx.conf /etc/osapi/nginx.conf
# In Docker, the network of the container is closed already, and the guestbook runs beside it.
RUN sed -i 's/listen 127\.0\.0\.1:8080;/listen 8080;/' /etc/osapi/nginx.conf \
    && grep -q 'listen 8080;' /etc/osapi/nginx.conf \
    && printf 'upstream guestbook {\n    server guestbook:80;\n}\n' >/etc/osapi/guestbook.conf
COPY --chmod=755 docker/secret.sh /docker-entrypoint.d/50-osapi-secret.sh
EXPOSE 8080
CMD ["nginx", "-c", "/etc/osapi/nginx.conf", "-g", "daemon off;"]
