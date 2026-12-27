FROM php:8.4-apache
COPY docker/apache.conf /etc/apache2/sites-available/000-default.conf
COPY home-api/index.php /opt/osapi-home/index.php
# A new named volume copies this ownership, so PHP can write the database.
RUN install -d -o www-data -g www-data -m 750 /var/lib/osapi-home
ENV DB_PATH=/var/lib/osapi-home/guestbook.sqlite
