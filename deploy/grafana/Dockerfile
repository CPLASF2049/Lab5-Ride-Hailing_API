FROM grafana/grafana-oss:11.2.0

COPY build /usr/share/grafana/build
COPY emails /usr/share/grafana/emails
COPY grafana.ini /etc/grafana/grafana.ini

WORKDIR /usr/share/grafana
EXPOSE 3000
ENTRYPOINT ["/usr/share/grafana/bin/grafana"]
CMD ["server", "--homepath=/usr/share/grafana", "--config=/etc/grafana/grafana.ini"]
